import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { UsageDoc, type Conversation, type Cursor } from "@earendil-works/pi-durable";
import { context, type AgentRuntime } from "../runtime-types.ts";

import { log, logError } from "../log.ts";
import { config } from "../config.ts";
import { routePage } from "../extensions/pages.ts";
import { routeView } from "../extensions/views.ts";

import { existsSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { topicTitle } from "../core/threads.ts";

import {
  allowedCorsOrigin,
  bearer,
  configuredExtraHosts,
  entryText,
  isAllowedHost,
  isBlockedCrossSite,
  PayloadTooLargeError,
  send,
  tokenMatches,
  MAX_JSON_BYTES,
} from "./http-util.ts";
export {
  allowedCorsOrigin,
  isAllowedHost,
  isAllowedWsOrigin,
  isBlockedCrossSite,
  resolveWorkspaceFile,
} from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { handleChatRoutes } from "./chat.ts";
import { handleTasksRoutes } from "./tasks.ts";
import { handleGitRoutes } from "./git.ts";
import { handleAdminRoutes } from "./admin.ts";
import { attachWebSocketServer } from "./ws.ts";
import { toConversationId } from "../ids.ts";

/**
 * Local HTTP + WebSocket bridge so a desktop client is just another watcher.
 *
 * It runs inside the agent process on purpose: one storage, one writer. The client
 * never opens SQLite; it subscribes to `conversation.watch()` and posts input.
 */

/**
 * pi-durable answers a failed storage write by marking the session dead: every request after
 * it fails the same way, and only a reopen repairs it. The client cannot do that, so the
 * bridge asks the process to be replaced. The marker keeps a genuinely broken database from
 * turning into a restart loop nobody reads.
 */
const SELF_HEAL_MARKER = join(dirname(config.dbPath), "storage-selfheal");
const SELF_HEAL_COOLDOWN_MS = 10 * 60_000;

function isDeadSession(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /storage error|already belongs to conversation/i.test(message);
}

async function shouldReopenSession(): Promise<boolean> {
  try {
    const info = await stat(SELF_HEAL_MARKER);
    if (Date.now() - info.mtimeMs < SELF_HEAL_COOLDOWN_MS) return false;
  } catch {
    // No marker yet: this is the first dead session in a while.
  }
  await writeFile(SELF_HEAL_MARKER, new Date().toISOString()).catch((error: unknown) => { logError("http", "could not write self-heal marker", error); });
  return true;
}

type AgentServer = { port: number; close(): Promise<void> };

/** When this bridge started answering: what an uptime is measured from. */
const BRIDGE_STARTED_AT = Date.now();

export async function startAgentServer(
  runtime: AgentRuntime,
  channelHttp?: (req: IncomingMessage, res: ServerResponse, url: URL, path: string) => Promise<boolean>,
): Promise<AgentServer> {
  const { port, host } = config.http;
  if (port <= 0) {
    return { port: 0, close: async () => {} };
  }

  const resolveConversation = async (id: number | undefined): Promise<Conversation | undefined> => {
    if (id === undefined) return undefined;
    const conversation = await runtime.harness.conversation(toConversationId(id), context);
    // A client submission must still resolve its surface, or an approval raised by
    // that run would have nowhere to go.
    if (conversation !== undefined) await runtime.attachSurface(id).catch((error: unknown) => { logError("http", "could not attach surface", error); });
    return conversation;
  };

  /** The directory a conversation works in: its worktree, or the shared workspace. */
  const dirFor = async (conversationId: number | undefined): Promise<string> => {
    const conversation = await resolveConversation(conversationId);
    if (conversation === undefined) return config.workspace;
    const agent = await conversation.agent(context).catch((error: unknown) => { logError("http", "conversation agent lookup failed", error); return undefined; });
    const cwd = agent?.cwd;
    if (cwd !== undefined && cwd.length > 0 && existsSync(cwd)) return cwd;
    // A sweep can drop an idle checkout under a live chat. Rebuild it rather than hand
    // every tool call a directory that is gone.
    if (conversationId !== undefined) {
      const healed = await runtime.ensureCheckout(conversationId).catch((error: unknown) => { logError("http", "conversation checkout repair failed", error); return undefined; });
      if (healed !== undefined) return healed;
    }
    return cwd ?? config.workspace;
  };

  /** How many human turns a chat has had, for "average cost per turn". */
  const countTurns = async (conversationId: number): Promise<number> => {
    const conversation = await runtime.harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("http", "conversation lookup failed", error); return undefined; });
    if (conversation === undefined) return 0;
    let cursor: Cursor | undefined;
    let turns = 0;
    // Bounded: a conversation longer than 6000 entries reports what it counted.
    for (let page = 0; page < 12; page += 1) {
      const result = await conversation
        .entries({ order: "ascending" }, 500, cursor, context)
        .catch((error: unknown) => { logError("http", "turn count entries lookup failed", error); return undefined; });
      if (result === undefined) break;
      turns += result.items.filter((entry) => entry.kind === "pi.user").length;
      cursor = result.next;
      if (cursor === undefined) break;
    }
    return turns;
  };

  /** Per-conversation spend, straight from the usage ledger the harness keeps. */
  const usageOf = async (conversationId: number): Promise<{ cost: number; tokens: number }> => {
    const ledger = await runtime.harness.snapshot(UsageDoc, toConversationId(conversationId), context).catch((error: unknown) => { logError("http", "usage snapshot lookup failed", error); return undefined; });
    let cost = 0;
    let tokens = 0;
    const add = (bucket: unknown): void => {
      if (typeof bucket !== "object" || bucket === null) return;
      const entry = bucket as { cost?: { total?: number }; totalTokens?: number };
      cost += entry.cost?.total ?? 0;
      tokens += entry.totalTokens ?? 0;
    };
    for (const bucket of Object.values(ledger?.models ?? {})) add(bucket);
    for (const bucket of Object.values(ledger?.tools ?? {})) add(bucket);
    return { cost, tokens };
  };

  /**
   * A topic's name, for a fork made before topics were named at the fork: the latest ask.
   * A long tool loop can put it dozens of entries behind the newest page, so page back
   * for it; the answer is cached because the client asks every five seconds.
   */
  const askTitles = new Map<number, { title: string; at: number }>();
  const ASK_TITLES_CAP = 100;
  const latestAsk = async (conversationId: number, conversation: Conversation): Promise<string> => {
    const cached = askTitles.get(conversationId);
    if (cached !== undefined && Date.now() - cached.at < 60 * 60_000) return cached.title;
    let cursor: Cursor | undefined;
    let title = "";
    // Bounded: the worst fork in the log was 599 entries behind, and a topic that never
    // asked anything keeps its hex fallback rather than being walked to the parent's start.
    for (let page = 0; page < 20; page += 1) {
      const result = await conversation
        .entries({ order: "descending" }, 100, cursor, context)
        .catch((error: unknown) => { logError("http", "topic title entries lookup failed", error); return undefined; });
      if (result === undefined) break;
      const last = result.items.find((entry) => entry.kind === "pi.user");
      if (last !== undefined) {
        title = topicTitle(entryText(last.model));
        break;
      }
      cursor = result.next;
      if (cursor === undefined) break;
    }
    if (askTitles.size >= ASK_TITLES_CAP && !askTitles.has(conversationId)) {
      // Bounded cache: evict the least recently cached title.
      let oldestKey: number | undefined;
      let oldestAt = Infinity;
      for (const [key, value] of askTitles) {
        if (value.at < oldestAt) {
          oldestAt = value.at;
          oldestKey = key;
        }
      }
      if (oldestKey !== undefined) askTitles.delete(oldestKey);
    }
    askTitles.set(conversationId, { title, at: Date.now() });
    return title;
  };


  const extraHosts = configuredExtraHosts();
  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, extraHosts)) {
        return send(res, 403, { error: "forbidden host" });
      }
      const corsOrigin = allowedCorsOrigin(req.headers.origin);
      if (corsOrigin !== undefined) {
        res.setHeader("access-control-allow-origin", corsOrigin);
        res.setHeader("access-control-allow-headers", "authorization, content-type, x-agent-token");
        res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
        res.setHeader("vary", "Origin");
      }
      if (req.method === "OPTIONS") return send(res, 204, {});
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const path = url.pathname;

      // A one-time page carries its own credential in the path, so it is answered before the API
      // token: the person opening the link has no token and should not need one. Top-level browser
      // navigation from Feishu/chat is allowed, while cross-site XHR/fetch from arbitrary web pages
      // is still rejected.
      if (!isBlockedCrossSite(req.headers, req.method, { allowTopLevelNavigate: true })) {
        const page = await routePage(req.method ?? "GET", path, async () => {
          let body = "";
          let total = 0;
          for await (const chunk of req) {
            total += Buffer.byteLength(chunk as Buffer | string);
            if (total > MAX_JSON_BYTES) throw new PayloadTooLargeError();
            body += String(chunk);
          }
          return body;
        });
        if (page !== undefined) {
          res.writeHead(page.status, {
            "content-type": page.type,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
          });
          res.end(page.body);
          return;
        }

        const view = routeView(req.method ?? "GET", path);
        if (view !== undefined) {
          res.writeHead(view.status, {
            "content-type": view.type,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
          });
          res.end(req.method === "HEAD" ? "" : view.body);
          return;
        }
      }

      if (isBlockedCrossSite(req.headers, req.method)) {
        return send(res, 403, { error: "cross-site request blocked" });
      }
      if (channelHttp !== undefined && (await channelHttp(req, res, url, path))) return;
      if (!tokenMatches(bearer(req))) return send(res, 401, { error: "unauthorized" });

      // One Feishu event, forwarded by feishu-gw when it owns the long connection. The answer is
      // whatever the card-action handler returned — Feishu shows that answer for a click — so it is
      // passed back verbatim instead of being wrapped.
      const routeContext: ServerRouteContext = { runtime, context, req, res, url, path, startedAt: BRIDGE_STARTED_AT, resolveConversation, dirFor, countTurns, usageOf, latestAsk };
      if (await handleAdminRoutes(routeContext)) return;
      if (await handleChatRoutes(routeContext)) return;
      if (await handleTasksRoutes(routeContext)) return;
      if (await handleGitRoutes(routeContext)) return;

      return send(res, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return send(res, 413, { error: error.message });
      }
      const dead = isDeadSession(error);
      logError("http", `${req.method} ${req.url} failed${dead ? " (session is dead)" : ""}`, error);
      if (dead && (await shouldReopenSession())) {
        // pi-durable marks a session failed for good: every later request fails the same way
        // until the storage is reopened, so a restart is the repair rather than a dead client.
        logError("http", "reopening the session by exiting; launchd starts a new process", undefined);
        setTimeout(() => process.exit(1), 250);
      }
      return send(res, dead ? 503 : 500, { error: (error as Error).message, sessionDead: dead });
    }
  });

  const wsBridge = attachWebSocketServer(server, { context, resolveConversation });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  log("http", `client bridge listening`, { url: `http://${host}:${boundPort}`, auth: config.http.token.length > 0 });

  return {
    port: boundPort,
    close: async () => {
      await wsBridge.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

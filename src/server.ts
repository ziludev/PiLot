import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { UsageDoc, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import { ChatsToken, context, type AgentRuntime } from "./harness.ts";
import { getFeishuStatus, handleGatewayEvent, stopConversation } from "./feishu.ts";
import { startTurn } from "./channel.ts";
import { log, logError } from "./log.ts";
import { config } from "./config.ts";
import { routePage } from "./pages.ts";
import { subAgentActivity, taskLog } from "./activity.ts";
import { lastStops } from "./turn-status.ts";
import { collectChanges, commitChanges, ensureRepo } from "./changes.ts";
import { mergeWorktree } from "./worktree.ts";
import { listApprovals, resolveApproval } from "./approvals.ts";
import { dead as deadLetters, discard as discardDead, pending as pendingOutbox, redrive } from "./outbox.ts";
import { BLANKET } from "./grants.ts";
import { surfaceMeta, updateSurfaceMeta } from "./surface-meta.ts";
import { ChatPolicy, chatAccess, memoryOwnerOf, ownerChatId, setChatLevel, type ChatLevel } from "./access.ts";
import { recent } from "./audit.ts";
import { removeWorktree, worktreePaths } from "./worktree.ts";
import { branches, commitDiff, commitLog, compareUrl, gitBranchOf, pushBranch, remoteInfo } from "./git-info.ts";
import { createBranch, deleteBranch, listBranches } from "./branches.ts";
import { deriveStages } from "./stages.ts";
import { createMergeRequest, findMergeRequest, mergeMergeRequest } from "./mr.ts";
import { jobTrace, pipelineWithJobs, retryWork } from "./pipeline.ts";
import { activeToolCalls, interruptToolCall } from "./toolbox/client.ts";
import { existsSync } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ConversationProjectDoc } from "./projects.ts";
import { ChatMemory, GlobalMemory, WorkMemory } from "./memory.ts";
import { healthReport } from "./health.ts";
import { healthKey, modelVerdicts, recordModelOutcome, type ModelVerdict } from "./model-health.ts";
import { probeModel } from "./model-probe.ts";
import { topicTitle, type ThreadInfo } from "./threads.ts";
import { TaskSpend } from "./spend.ts";
import { Routine, parseSchedule } from "./routines.ts";
import { buildEntry, buildStray, buildSurface, buildTask, cacheSummary } from "./wire.ts";
import { taskTitle } from "./task-title.ts";

/**
 * Local HTTP + WebSocket bridge so a desktop client is just another watcher.
 *
 * It runs inside the agent process on purpose: one storage, one writer. The client
 * never opens SQLite; it subscribes to `conversation.watch()` and posts input.
 */

type Json = Record<string, unknown>;

function bearer(req: IncomingMessage): string {
  const header = req.headers["authorization"];
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7);
  const alt = req.headers["x-agent-token"];
  return typeof alt === "string" ? alt : "";
}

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
  await writeFile(SELF_HEAL_MARKER, new Date().toISOString()).catch(() => {});
  return true;
}

function tokenMatches(given: string): boolean {
  const expected = config.http.token;
  if (expected.length === 0) return true;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_JSON_BYTES = 8 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "PayloadTooLargeError";
  }
}

/** Allow CORS only for local loopback / file WebView origins, never arbitrary websites. */
export function allowedCorsOrigin(origin: string | undefined): string | undefined {
  if (origin === undefined || origin === "") return undefined;
  if (origin === "null") return "null";
  // The packaged desktop client is a mygo WebView: its page comes from mygo's own scheme, so
  // every call to the loopback bridge is cross-origin. Only a bundled app can claim this origin.
  if (/^mygo:\/\/localhost(:\d+)?$/i.test(origin)) return origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return origin;
  return undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Resolves a requested file inside `root`, rejecting both lexical traversal (`..`) and
 * symlink escapes (`realpath` pointing outside `realpath(root)`).
 */
export async function resolveWorkspaceFile(
  root: string,
  requested: string,
): Promise<{ ok: true; absolute: string; rel: string; size: number } | { ok: false; status: 400 | 404; error: string }> {
  const absolute = isAbsolute(requested) ? requested : resolve(root, requested);
  const rel = relative(root, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, status: 400, error: "path outside workspace" };
  }
  try {
    const info = await stat(absolute);
    if (!info.isFile()) return { ok: false, status: 404, error: "not a file" };
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(absolute)]);
    const realRel = relative(realRoot, realTarget);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return { ok: false, status: 400, error: "path outside workspace" };
    }
    return { ok: true, absolute: realTarget, rel, size: info.size };
  } catch {
    return { ok: false, status: 404, error: "not a file" };
  }
}

/** Plain text of one entry's messages, for search snippets. */
function entryText(model: unknown): string {
  const messages = Array.isArray(model) ? (model as Array<Record<string, unknown>>) : [];
  const parts: string[] = [];
  for (const message of messages) {
    const content = message["content"];
    if (typeof content === "string") parts.push(content);
    else if (Array.isArray(content)) {
      for (const part of content as Array<Record<string, unknown>>) {
        if (part["type"] === "text" && typeof part["text"] === "string") parts.push(part["text"]);
        else if (part["type"] === "thinking" && typeof part["thinking"] === "string") parts.push(part["thinking"]);
        else if (part["type"] === "toolCall") parts.push(`[${String(part["name"] ?? "tool")}]`);
      }
    }
    if (typeof message["toolName"] === "string") parts.push(`[${message["toolName"]}]`);
  }
  return parts.join("\n");
}

async function execGit(dir: string, args: string[]): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)("git", ["-C", dir, ...args]);
  return stdout;
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer);
    total += buf.byteLength;
    if (total > MAX_JSON_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as Json;
  } catch {
    return {};
  }
}

function conversationIdOf(value: Json): number | undefined {
  const raw = value["conversationId"];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) return Number(raw);
  return undefined;
}

type AgentServer = { port: number; close(): Promise<void> };

/** When this bridge started answering: what an uptime is measured from. */
const BRIDGE_STARTED_AT = Date.now();

export async function startAgentServer(runtime: AgentRuntime): Promise<AgentServer> {
  const { port, host } = config.http;
  if (port <= 0) {
    return { port: 0, close: async () => {} };
  }

  const resolveConversation = async (id: number | undefined): Promise<Conversation | undefined> => {
    if (id === undefined) return undefined;
    const conversation = await runtime.harness.conversation(id as never, context);
    // A client submission must still resolve its surface, or an approval raised by
    // that run would have nowhere to go.
    if (conversation !== undefined) await runtime.attachSurface(id).catch(() => {});
    return conversation;
  };

  /** The directory a conversation works in: its worktree, or the shared workspace. */
  const dirFor = async (conversationId: number | undefined): Promise<string> => {
    const conversation = await resolveConversation(conversationId);
    if (conversation === undefined) return config.workspace;
    const agent = await conversation.agent(context).catch(() => undefined);
    const cwd = agent?.cwd;
    if (cwd !== undefined && cwd.length > 0 && existsSync(cwd)) return cwd;
    // A sweep can drop an idle checkout under a live chat. Rebuild it rather than hand
    // every tool call a directory that is gone.
    if (conversationId !== undefined) {
      const healed = await runtime.ensureCheckout(conversationId).catch(() => undefined);
      if (healed !== undefined) return healed;
    }
    return cwd ?? config.workspace;
  };

  const server = createServer(async (req, res) => {
    try {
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
      // token: the person opening the link has no token and should not need one.
      const page = await routePage(req.method ?? "GET", path, async () => {
        let body = "";
        for await (const chunk of req) body += String(chunk);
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

      if (!tokenMatches(bearer(req))) return send(res, 401, { error: "unauthorized" });

      // One Feishu event, forwarded by feishu-gw when it owns the long connection. The answer is
      // whatever the card-action handler returned — Feishu shows that answer for a click — so it is
      // passed back verbatim instead of being wrapped.
      if (req.method === "POST" && path === "/feishu/events") {
        const payload = (await readJson(req)) as { type?: string; eventId?: string; eventType?: string; event?: unknown };
        const answer = await handleGatewayEvent({
          // "event" is everything that is not a message or a click: being added to a chat, and
          // whatever else the gateway learns without anybody typing. It used to fall through to
          // "message" and the dispatcher looked for a message handler that does not exist.
          type: payload.type === "card" ? "card" : payload.type === "event" ? "event" : "message",
          eventId: payload.eventId,
          eventType: payload.eventType,
          event: payload.event,
        });
        return send(res, 200, answer ?? {});
      }

      /** How many human turns a chat has had, for "average cost per turn". */
      const countTurns = async (conversationId: number): Promise<number> => {
        const conversation = await runtime.harness.conversation(conversationId as never, context).catch(() => undefined);
        if (conversation === undefined) return 0;
        let cursor: unknown;
        let turns = 0;
        // Bounded: a conversation longer than 6000 entries reports what it counted.
        for (let page = 0; page < 12; page += 1) {
          const result = await conversation
            .entries({ order: "ascending" }, 500, cursor as never, context)
            .catch(() => undefined);
          if (result === undefined) break;
          turns += result.items.filter((entry) => entry.kind === "pi.user").length;
          cursor = result.next;
          if (cursor === undefined) break;
        }
        return turns;
      };

      /** Per-conversation spend, straight from the usage ledger the harness keeps. */
      const usageOf = async (conversationId: number): Promise<{ cost: number; tokens: number }> => {
        const ledger = await runtime.harness.snapshot(UsageDoc, conversationId as never, context).catch(() => undefined);
        let cost = 0;
        let tokens = 0;
        const add = (bucket: unknown): void => {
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
      const latestAsk = async (conversationId: number, conversation: Conversation): Promise<string> => {
        const cached = askTitles.get(conversationId);
        if (cached !== undefined && Date.now() - cached.at < 60 * 60_000) return cached.title;
        let cursor: unknown;
        let title = "";
        // Bounded: the worst fork in the log was 599 entries behind, and a topic that never
        // asked anything keeps its hex fallback rather than being walked to the parent's start.
        for (let page = 0; page < 20; page += 1) {
          const result = await conversation
            .entries({ order: "descending" }, 100, cursor as never, context)
            .catch(() => undefined);
          if (result === undefined) break;
          const last = result.items.find((entry) => entry.kind === "pi.user");
          if (last !== undefined) {
            title = topicTitle(entryText(last.model));
            break;
          }
          cursor = result.next;
          if (cursor === undefined) break;
        }
        askTitles.set(conversationId, { title, at: Date.now() });
        return title;
      };

      if (req.method === "GET" && path === "/api/state") {
        const [inspection, usage, projects, chatsDoc, metaDoc, threadsDoc, projectDoc] = await Promise.all([
          runtime.harness.inspect(context),
          runtime.harness.usage(context),
          runtime.projects(),
          runtime.harness.snapshot(ChatsToken, context).catch(() => undefined),
          surfaceMeta(runtime.harness, context).catch(() => ({})),
          runtime.threads().catch((error: unknown) => {
            logError("server", "could not read thread index", error);
            return {} as Record<string, ThreadInfo>;
          }),
          runtime.harness.snapshot(ConversationProjectDoc, context).catch(() => undefined),
        ]);
        const chats = chatsDoc as { chats: Record<string, number> } | undefined;
        const meta: Record<
          string,
          { title?: string; archived?: boolean; topic?: boolean; chatType?: "p2p" | "group" }
        > = metaDoc;
        const threads: Record<string, ThreadInfo> = threadsDoc;
        const projectByConv = projectDoc?.byConversation ?? {};
        const entries = Object.entries(chats?.chats ?? {});
        // Read before the surfaces are built: one query serves all of them.
        const stops = lastStops(config.dbPath, [
          ...entries.map(([, conversationId]) => Number(conversationId)),
          ...Object.entries(threads)
            .filter(([, info]) => info.surfaceId !== undefined)
            .map(([conversationId]) => Number(conversationId)),
        ]);
        const surfaces = await Promise.all(
          entries.map(async ([surfaceId, conversationId]) => {
            const kind = surfaceId.startsWith("oc_") ? "feishu" : surfaceId.startsWith("client:") ? "client" : "other";
            const conversation = await runtime.harness
              .conversation(conversationId as never, context)
              .catch(() => undefined);
            const title =
              conversation === undefined
                ? ""
                : await conversation
                    .entries({ order: "ascending" }, 12, undefined, context)
                    .then((page) => {
                      const first = page.items.find((entry) => entry.kind === "pi.user");
                      return first === undefined ? "" : topicTitle(entryText(first.model));
                    })
                    .catch(() => "");
            const own = meta[surfaceId];
            const spend = await usageOf(conversationId).catch(() => ({ cost: 0, tokens: 0 }));
            const thread = threads[String(conversationId)];
            return buildSurface({
              surfaceId,
              conversationId,
              kind,
              // A forked topic: the client nests it under the chat it branched from.
              threadKey: thread?.key,
              threadParent: thread?.parent,
              cost: spend.cost,
              tokens: spend.tokens,
              title: own?.title ?? title,
              archived: own?.archived === true,
              // What the rail files this chat under: 群聊, 话题, 私聊, or 其他 when the
              // bridge has never heard from the chat and so never asked Feishu what it is.
              chatType: own?.chatType,
              topic: own?.topic === true,
              projectId: projectByConv[String(conversationId)],
              lastStop: stops.get(conversationId as unknown as number),
            });
          }),
        );
        // A topic fork shares its parent's surface, so the chat map only ever names the
        // parent. List the forks too, or the client cannot read what the bot said in a
        // topic at all.
        const listed = new Set(surfaces.map((surface) => surface.conversationId));
        for (const [id, info] of Object.entries(threads)) {
          const conversationId = Number(id);
          if (listed.has(conversationId) || info.surfaceId === undefined) continue;
          const conversation = await runtime.harness
            .conversation(conversationId as never, context)
            .catch(() => undefined);
          if (conversation === undefined) continue;
          // A topic is named by the message that opened it, recorded when it forked. Forks made
          // before that fall back to their latest ask: a topic inherits its chat's history, so
          // its first user message would be the parent's question, not this topic's.
          const title = info.title ?? (await latestAsk(conversationId, conversation));
          const spend = await usageOf(conversationId).catch(() => ({ cost: 0, tokens: 0 }));
          const own = meta[info.surfaceId];
          surfaces.push(
            buildSurface({
              surfaceId: info.surfaceId,
              conversationId,
              kind: "feishu",
              threadKey: info.key,
              threadParent: info.parent,
              cost: spend.cost,
              tokens: spend.tokens,
              title: title.length > 0 ? title : `话题 ${info.key.slice(-6)}`,
              archived: own?.archived === true,
              chatType: own?.chatType,
              topic: true,
              projectId: projectByConv[String(conversationId)],
              lastStop: stops.get(conversationId),
            }),
          );
        }

        return send(res, 200, {
          feishu: getFeishuStatus(),
          projects,
          surfaces,
          tasks: inspection.tasks.map((task) => ({
            id: task.record.id,
            kind: task.record.kind,
            conversationId: task.record.conversationId,
            background: task.record.background === true,
            state: (task.state as unknown as { kind?: string }).kind ?? "?",
            // Sleeping tasks know when they wake; reminders carry their own text.
            until: (task.state as unknown as { until?: number }).until,
            title: taskTitle(task.record.kind, task.record.input),
          })),
          // Derived, because the ledger keeps uncached and cached prompt tokens apart.
          cache: cacheSummary(usage as unknown as { models?: Record<string, { input?: number; cacheRead?: number }> }),
          usage,
        });
      }

      if (req.method === "GET" && path === "/api/health") {
        // Never 5xx: the client reads a failed health check as "the agent is gone".
        return send(res, 200, await healthReport(runtime, context, BRIDGE_STARTED_AT));
      }

      if (req.method === "GET" && path === "/api/projects") {
        return send(res, 200, { projects: await runtime.projects() });
      }

      // Delivery failure used to end at a log line. These three let a lost message be found,
      // replayed, or dropped on purpose — from `durable outbox` or the desktop app.
      if (req.method === "GET" && path === "/api/outbox") {
        const [waiting, dead] = await Promise.all([
          pendingOutbox(runtime.harness, context).catch(() => []),
          deadLetters(runtime.harness, context).catch(() => []),
        ]);
        return send(res, 200, { pending: waiting, dead });
      }

      if (req.method === "POST" && (path === "/api/outbox/retry" || path === "/api/outbox/drop")) {
        const body = await readJson(req);
        const raw = typeof body["id"] === "string" ? (body["id"] as string).trim() : "";
        // An empty id means every dead letter: the CLI spells that as `all`.
        const id = raw.length === 0 || raw === "all" ? undefined : raw;
        const moved =
          path === "/api/outbox/retry"
            ? await redrive(runtime.harness, context, id)
            : await discardDead(runtime.harness, context, id);
        return send(res, moved === 0 ? 404 : 200, { moved });
      }

      if (req.method === "POST" && path === "/api/projects") {
        const body = await readJson(req);
        const raw = typeof body["path"] === "string" ? (body["path"] as string).trim() : "";
        if (raw.length === 0) return send(res, 400, { error: "path required" });
        const result = await runtime.addProject(raw);
        return send(res, result.status === "added" || result.status === "exists" ? 200 : 400, result);
      }

      if (req.method === "POST" && path === "/api/projects/remove") {
        const body = await readJson(req);
        const id = typeof body["id"] === "string" ? (body["id"] as string).trim() : "";
        if (id.length === 0) return send(res, 400, { error: "id required" });
        const result = await runtime.removeProject(id);
        if (result.status === "missing") return send(res, 404, result);
        if (result.status === "builtin") return send(res, 400, result);
        return send(res, 200, result);
      }

      if (req.method === "POST" && path === "/api/surface-meta") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        const surfaceId =
          typeof body["surfaceId"] === "string" && body["surfaceId"].length > 0
            ? (body["surfaceId"] as string)
            : conversationId === undefined
              ? undefined
              : await runtime.surfaceOf(conversationId);
        if (surfaceId === undefined) return send(res, 400, { error: "surfaceId or conversationId required" });
        const title = "title" in body ? (body["title"] === null ? null : String(body["title"])) : undefined;
        const archived = typeof body["archived"] === "boolean" ? (body["archived"] as boolean) : undefined;
        await updateSurfaceMeta(runtime.harness, context, surfaceId, { title, archived });
        return send(res, 200, { ok: true, surfaceId });
      }

      if (req.method === "POST" && path === "/api/worktree/remove") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const force = body["force"] === true;
        const result = await removeWorktree(await runtime.projectPathOf(conversationId), conversationId, {
          force,
          base: await runtime.baseBranchOf(conversationId),
          // An adopted stray is not where the conversation id says it is.
          dir: await runtime.checkoutDir(conversationId),
        });
        // The conversation and its transcript stay: only the checkout is gone. Point it
        // back at the shared workspace so the chat keeps working instead of failing
        // every tool call on a missing cwd.
        if (result.status === "removed" || result.status === "absent") {
          const conversation = await resolveConversation(conversationId);
          await conversation?.configure({ cwd: config.workspace }, context).catch(() => {});
        }
        return send(res, 200, { ...result, conversationId });
      }

      if (req.method === "POST" && path === "/api/conversations") {
        const body = await readJson(req);
        const requested = typeof body["surfaceId"] === "string" ? (body["surfaceId"] as string) : "";
        // Client chats get their own namespace so they never collide with Feishu ids.
        const surfaceId = requested.startsWith("client:") ? requested : `client:${Date.now().toString(36)}`;
        const projectId = typeof body["projectId"] === "string" ? (body["projectId"] as string) : undefined;
        // A named branch is how one requirement spans several projects: every project's
        // worktree then checks out the same name.
        const branch = typeof body["branch"] === "string" ? (body["branch"] as string).trim() : "";
        const conversation = await runtime.newConversation(surfaceId, projectId, undefined, branch.length > 0 ? branch : undefined);
        return send(res, 200, { conversationId: conversation.id as unknown as number, surfaceId });
      }

      if (req.method === "POST" && path === "/api/branch-name") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const branch = typeof body["branch"] === "string" ? (body["branch"] as string).trim() : "";
        if (branch.length === 0) return send(res, 400, { error: "branch required" });
        const named = await runtime.setBranchName(conversationId, branch);
        log("http", "branch name", { conversationId, branch, status: named.status });
        return send(res, 200, named);
      }

      if (req.method === "GET" && path === "/api/extensions") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const rows = await runtime.extensions(conversationId);
        return send(res, 200, { extensions: rows });
      }

      if (req.method === "POST" && path === "/api/extensions") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const name = typeof body["name"] === "string" ? (body["name"] as string) : "";
        if (name.length === 0) return send(res, 400, { error: "name required" });
        const enabled = body["enabled"] === true;
        const result = await runtime.setExtension(conversationId, name, enabled);
        return send(res, 200, result);
      }

      if (req.method === "GET" && path === "/api/workflow") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        return send(res, 200, { conversationId, workflow: await runtime.workflowOf(conversationId) });
      }

      if (req.method === "POST" && path === "/api/workflow") {
        const body = await readJson(req);
        const projectId = typeof body["projectId"] === "string" ? (body["projectId"] as string) : "";
        if (projectId.length === 0) return send(res, 400, { error: "projectId required" });
        const patch: Record<string, unknown> = {};
        for (const key of ["origin", "testBase", "releaseTarget"]) {
          if (typeof body[key] === "string") patch[key] = (body[key] as string).trim();
        }
        if (typeof body["roundLimit"] === "number" && (body["roundLimit"] as number) > 0) patch["roundLimit"] = body["roundLimit"];
        const workflow = await runtime.setWorkflow(projectId, patch);
        return send(res, 200, { projectId, workflow });
      }

      if (req.method === "GET" && path === "/api/stages") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const projectPath = await runtime.projectPathOf(conversationId);
        const worktree = await dirFor(conversationId);
        // 提测 goes to the project's test branch, not to the branch the work was
        // cut from: the two being the same is what made a fresh branch look
        // already released.
        const flow = await runtime.workflowOf(conversationId);
        const origin = (await runtime.baseBranchOf(conversationId)).trim();
        const current = (await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
        const base = (url.searchParams.get("testBase") ?? flow.testBase).trim();
        const target = (url.searchParams.get("target") ?? flow.releaseTarget).trim();
        const limit = Number(url.searchParams.get("roundLimit") ?? String(flow.roundLimit));
        const report = await deriveStages(projectPath, worktree, {
          origin: origin.length > 0 ? origin : flow.origin,
          base: base.length > 0 ? base : "release/test",
          branch: current,
          target,
          roundLimit: Number.isFinite(limit) && limit > 0 ? limit : flow.roundLimit,
        });
        return send(res, 200, { project: projectPath, worktree, ...report });
      }

      if (req.method === "GET" && path === "/api/worktrees") {
        const projectId = url.searchParams.get("projectId") ?? undefined;
        const rows = await runtime.strays(projectId);
        // Built at the wire boundary: the store keeps `conversationId` optional, the
        // client's struct has an int, and the fixture should show the key either way.
        return send(res, 200, { worktrees: rows.map(buildStray) });
      }

      if (req.method === "POST" && path === "/api/worktrees/adopt") {
        const body = await readJson(req);
        const dir = typeof body["dir"] === "string" ? (body["dir"] as string) : "";
        const projectId = typeof body["projectId"] === "string" ? (body["projectId"] as string) : undefined;
        const requested = typeof body["surfaceId"] === "string" ? (body["surfaceId"] as string) : "";
        const surfaceId = requested.startsWith("client:") ? requested : `client:${Date.now().toString(36)}`;
        if (dir.length === 0) return send(res, 400, { error: "dir required" });
        const adopted = await runtime.adoptWorktree(surfaceId, projectId, dir);
        if ("error" in adopted) return send(res, 400, { error: adopted.error });
        return send(res, 200, {
          conversationId: adopted.conversation.id as unknown as number,
          surfaceId,
          dir: adopted.dir,
          branch: adopted.branch,
        });
      }

      /**
       * A switch is only worth making if the model answers. Listing is not serving: magpie lists
       * backends that are switched off upstream, and that is how a default model was set on
       * 2026-12-08 that failed every new chat with `model_error`. One token, one request, before
       * the document changes. `force` skips the check when the model is known good and the gateway
       * is merely slow.
       */
      const checkModel = async (
        provider: string,
        modelId: string,
        force: boolean,
      ): Promise<string | undefined> => {
        if (force) return undefined;
        const probe = await probeModel({ provider, modelId });
        await recordModelOutcome(runtime.harness, context, {
          provider,
          modelId,
          ok: probe.ok,
          at: Date.now(),
          ms: probe.ms,
          ...(probe.error === undefined ? {} : { error: probe.error }),
          source: "probe",
        }).catch((error: unknown) => logError("models", "could not record probe outcome", error));
        if (probe.ok || probe.skipped === true) return undefined;
        return probe.error ?? "no answer";
      };

      if (req.method === "GET" && path === "/api/models") {
        const [models, fallback, verdicts] = await Promise.all([
          Promise.resolve(runtime.models()),
          runtime.defaultModel().catch(() => undefined),
          modelVerdicts(runtime.harness, context).catch(() => new Map<string, ModelVerdict>()),
        ]);
        return send(res, 200, {
          // Health travels with the model, so the picker can warn about the one that failed and
          // stay quiet about the rest: only a recorded failure of that exact id is evidence.
          models: models.map((model) => {
            const verdict = verdicts.get(healthKey(model.provider, model.id));
            return verdict === undefined ? model : { ...model, health: verdict };
          }),
          default: fallback ?? { provider: config.model.provider, modelId: config.model.modelId },
        });
      }

      if (req.method === "POST" && path === "/api/default-model") {
        const body = await readJson(req);
        const provider = typeof body["provider"] === "string" ? body["provider"] : "";
        const modelId = typeof body["modelId"] === "string" ? body["modelId"] : "";
        if (provider.length === 0 || modelId.length === 0) return send(res, 400, { error: "provider and modelId required" });
        const thinkingLevel = typeof body["thinkingLevel"] === "string" ? body["thinkingLevel"] : undefined;
        const refused = await checkModel(provider, modelId, body["force"] === true);
        // 422, not 200: a caller that only reads the status must not believe the switch happened.
        if (refused !== undefined) {
          return send(res, 422, { error: `model ${provider}/${modelId} did not answer: ${refused}`, switched: false });
        }
        await runtime.setDefaultModel({ provider, modelId, thinkingLevel });
        return send(res, 200, { ok: true, switched: true });
      }

      if (req.method === "POST" && path === "/api/model") {
        const body = await readJson(req);
        const conversation = await resolveConversation(conversationIdOf(body));
        if (conversation === undefined) return send(res, 404, { error: "no such conversation" });
        const provider = typeof body["provider"] === "string" ? body["provider"] : "";
        const modelId = typeof body["modelId"] === "string" ? body["modelId"] : "";
        if (provider.length === 0 || modelId.length === 0) return send(res, 400, { error: "provider and modelId required" });
        const thinkingLevel = typeof body["thinkingLevel"] === "string" ? body["thinkingLevel"] : undefined;
        const refused = await checkModel(provider, modelId, body["force"] === true);
        if (refused !== undefined) {
          return send(res, 422, { error: `model ${provider}/${modelId} did not answer: ${refused}`, switched: false });
        }
        await runtime.setModel(conversation, { provider, modelId, thinkingLevel });
        log("http", "model switched", { conversationId: conversationIdOf(body), provider, modelId, thinkingLevel });
        return send(res, 200, { ok: true, switched: true });
      }

      if (req.method === "GET" && path === "/api/usage-calendar") {
        const days = Math.min(Number(url.searchParams.get("days") ?? 120) || 120, 365);
        const calendar = await runtime.usageCalendar(days);
        return send(res, 200, { days: calendar });
      }

      if (req.method === "GET" && path === "/api/conversation") {
        const id = Number(url.searchParams.get("id"));
        const conversation = await resolveConversation(Number.isFinite(id) ? id : undefined);
        if (conversation === undefined) return send(res, 404, { error: "no such conversation" });
        // Newest N, then flipped: `limit` must cut the tail, not the head.
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500);
        // `before` pages backwards: the client reads a chat in pages of entries,
        // oldest page last, instead of a chat always ending at its 200th entry.
        const before = Number(url.searchParams.get("before") ?? 0);
        // One entry past the page says whether another page waits behind it;
        // the extra entry is dropped below, so `limit` still means `limit`.
        const page = await conversation.entries(
          before > 0
            ? { order: "descending", maxEntryId: (before - 1) as unknown as EntryId }
            : { order: "descending" },
          limit + 1,
          undefined,
          context,
        );
        const hasMore = page.items.length > limit;
        const newestFirst = [...page.items.slice(0, limit)].reverse();
        const agent = await conversation.agent(context).catch(() => undefined);
        const waits = await runtime.approvalWaits(conversation.id as unknown as number).catch(() => []);
        const spend = await usageOf(conversation.id as unknown as number).catch(() => ({ cost: 0, tokens: 0 }));
        return send(res, 200, {
          conversationId: conversation.id as unknown as number,
          // Another page waits behind this one: the client offers to read it.
          hasMore,
          approvalWaits: waits,
          usage: { ...spend, turns: await countTurns(conversation.id as unknown as number) },
          model: agent?.model ?? null,
          thinkingLevel: agent?.thinkingLevel ?? null,
          entries: newestFirst.map((entry) =>
            buildEntry({
              id: entry.id as unknown as number,
              kind: entry.kind,
              model: entry.model,
              data: entry.data,
            }),
          ),
        });
      }

      if (req.method === "POST" && path === "/api/submit") {
        const body = await readJson(req);
        const conversation = await resolveConversation(conversationIdOf(body));
        if (conversation === undefined) return send(res, 404, { error: "no such conversation" });
        const text = typeof body["text"] === "string" ? body["text"] : "";
        const images = Array.isArray(body["images"])
          ? (body["images"] as Array<{ data?: string; mimeType?: string }>)
              .filter((image) => typeof image?.data === "string")
              .slice(0, 3)
              .map((image) => ({
                type: "image" as const,
                data: image.data as string,
                mimeType: typeof image.mimeType === "string" ? image.mimeType : "image/png",
              }))
          : [];
        if (text.trim().length === 0 && images.length === 0) return send(res, 400, { error: "empty text" });
        const mode = body["mode"];
        const whenBusy = mode === "steer" ? "steer" : mode === "reject" ? "reject" : "followUp";
        const content =
          images.length === 0
            ? text
            : [{ type: "text" as const, text: text.length > 0 ? text : "看看这几张图。" }, ...images];
        // The client sends one id per user action: a retried POST then returns the submission it
        // already created instead of writing a second one (pi-durable dedupes on requestId).
        const requestId = typeof body["requestId"] === "string" ? body["requestId"].trim().slice(0, 64) : "";
        const submission = await conversation.submit(
          { type: "input", content, whenBusy, ...(requestId.length > 0 ? { requestId } : {}) },
          context,
        );
        // The CLI has no reliable way to know when a run ended otherwise; let it wait
        // here rather than poll the view for a busy/idle transition it can miss.
        if (body["wait"] === true) {
          const settled = await submission.wait(context);
          const answer =
            settled.status === "done" && settled.answer !== undefined
              ? await runtime.answerText(conversation, settled.answer, settled.entry)
              : "";
          return send(res, 200, {
            submissionId: submission.id as unknown as number,
            status: settled.status,
            reason: settled.reason ?? null,
            answer,
          });
        }
        return send(res, 200, { submissionId: submission.id as unknown as number });
      }

      // An entry point for anything that is not Feishu: a git hook, an alarm, a cron on another
      // box. A hook starts a full turn in the owner's chat — card, streaming, answer — instead of
      // only poking a notification, because a poke leaves the thinking to whoever is not there.
      if (req.method === "POST" && (path === "/api/hook" || path.startsWith("/api/hook/"))) {
        const body = await readJson(req);
        const name = path === "/api/hook" ? "hook" : path.slice("/api/hook/".length).slice(0, 40) || "hook";
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (text.length === 0) return send(res, 400, { error: "text required" });
        const chatId =
          typeof body["chatId"] === "string" && body["chatId"].length > 0
            ? body["chatId"]
            : await ownerChatId(runtime.harness, context);
        if (chatId === undefined) return send(res, 503, { error: "no owner chat yet: say something to the bot once" });
        // A caller that retries sends its own key; a keyless hook is one-shot by design.
        const key = `hook:${name}:${typeof body["key"] === "string" ? body["key"].slice(0, 60) : Date.now()}`;
        log("http", "hook received", { name, chatId, key });
        // 202, not 200: the turn runs for minutes, the hook must not hold a caller's socket open.
        void startTurn(chatId, text, key).catch((error) => logError("http", "hook could not start a turn", error));
        return send(res, 202, { ok: true, chatId, key });
      }

      if (req.method === "POST" && path === "/api/abort") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        const conversation = await resolveConversation(conversationId);
        if (conversation === undefined) return send(res, 404, { error: "no such conversation" });
        // A waiting message is what the stop is for; nothing waiting, the run gets it. `all` is
        // the client's panic button: the run and the line behind it both go.
        const outcome = await stopConversation(runtime, conversationId as number, { all: body["all"] === true });
        return send(res, 200, { ok: true, ...outcome });
      }

      if (req.method === "POST" && path === "/api/reset") {
        const body = await readJson(req);
        const conversation = await resolveConversation(conversationIdOf(body));
        if (conversation === undefined) return send(res, 404, { error: "no such conversation" });
        await conversation.reset(typeof body["handoff"] === "string" ? (body["handoff"] as string) : undefined, context);
        return send(res, 200, { ok: true });
      }

      if (req.method === "GET" && path === "/api/memory") {
        const [global, work] = await Promise.all([
          runtime.harness.snapshot(GlobalMemory, context),
          runtime.harness.snapshot(WorkMemory, context),
        ]);
        const id = Number(url.searchParams.get("chat"));
        // A group topic reads the group's notes: the same list `/memo` edits and the model sees.
        const policy =
          Number.isFinite(id) && id > 0
            ? await runtime.harness.snapshot(ChatPolicy, id as never, context).catch(() => undefined)
            : undefined;
        const owner = Number.isFinite(id) && id > 0 ? memoryOwnerOf(policy, id) : undefined;
        const chat =
          owner === undefined ? undefined : await runtime.harness.snapshot(ChatMemory, owner as never, context);
        return send(res, 200, {
          global: global?.notes ?? [],
          work: work?.notes ?? [],
          chat: chat?.notes ?? [],
        });
      }

      if (req.method === "GET" && path === "/api/changes") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        const dir = await dirFor(Number.isFinite(conversationId) ? conversationId : undefined);
        const snapshot = await collectChanges(dir);
        const branch = await execGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
        return send(res, 200, { ...snapshot, workspace: dir, branch: branch.trim() });
      }

      if (req.method === "POST" && path === "/api/commit") {
        const body = await readJson(req);
        const message = typeof body["message"] === "string" && body["message"].trim().length > 0
          ? (body["message"] as string)
          : "workspace: checkpoint";
        const dir = await dirFor(conversationIdOf(body));
        await ensureRepo(dir);
        const head = await commitChanges(dir, message);
        return send(res, 200, { head });
      }


      if (req.method === "GET" && path === "/api/file") {
        const root = await dirFor(Number(url.searchParams.get("conversationId")));
        const requested = url.searchParams.get("path") ?? "";
        const resolved = await resolveWorkspaceFile(root, requested);
        if (!resolved.ok) return send(res, resolved.status, { error: resolved.error });
        const MAX = 512 * 1024;
        const raw = await readFile(resolved.absolute);
        const truncated = raw.byteLength > MAX;
        const content = raw.subarray(0, MAX).toString("utf8");
        return send(res, 200, {
          path: resolved.rel,
          size: resolved.size,
          truncated,
          lines: content.split("\n").length,
          content,
        });
      }

      if (req.method === "GET" && path === "/api/search") {
        const query = (url.searchParams.get("q") ?? "").trim();
        if (query.length < 2) return send(res, 200, { hits: [] });
        const needle = query.toLowerCase();
        const chats = (await runtime.harness.snapshot(ChatsToken, context).catch(() => undefined)) as
          | { chats: Record<string, number> }
          | undefined;
        const ids = Object.values(chats?.chats ?? {}).slice(0, 60);
        const hits: Array<{ conversationId: number; entryId: number; kind: string; snippet: string }> = [];
        for (const id of ids) {
          if (hits.length >= 30) break;
          const conversation = await resolveConversation(id);
          if (conversation === undefined) continue;
          const page = await conversation
            .entries({ order: "descending" }, 300, undefined, context)
            .catch(() => undefined);
          if (page === undefined) continue;
          for (const entry of page.items) {
            // Search the readable text, not the raw JSON: a snippet of escaped
            // tool payloads is useless in a result list.
            const text = entryText(entry.model);
            const at = text.toLowerCase().indexOf(needle);
            if (at === -1) continue;
            hits.push({
              conversationId: id,
              entryId: entry.id as unknown as number,
              kind: entry.kind,
              snippet: text.slice(Math.max(0, at - 60), at + 120).replace(/\s+/g, " ").trim(),
            });
            if (hits.length >= 30) break;
          }
        }
        return send(res, 200, { hits });
      }

      if (req.method === "POST" && path === "/api/merge") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const result = await mergeWorktree(
          await runtime.projectPathOf(conversationId),
          conversationId,
          await runtime.baseBranchOf(conversationId),
          // An adopted stray is not where the conversation id says it is.
          await runtime.checkoutDir(conversationId),
        );
        log("http", "merge requested", { conversationId, status: result.status });
        return send(res, 200, result);
      }

      if (req.method === "POST" && path === "/api/memory/curate") {
        const body = await readJson(req);
        const hours = Number(body["hours"] ?? 24);
        const result = await runtime.curateMemory(Number.isFinite(hours) ? hours : 24);
        return send(res, 200, result);
      }

      if (req.method === "POST" && path === "/api/memory/apply") {
        const body = await readJson(req);
        const accepted = Array.isArray(body["suggestions"])
          ? (body["suggestions"] as import("./curator.ts").Suggestion[])
          : [];
        const result = await runtime.applyMemorySuggestions(accepted);
        return send(res, 200, result);
      }

      if (req.method === "GET" && path === "/api/approvals") {
        return send(res, 200, { approvals: listApprovals() });
      }

      if (req.method === "POST" && path === "/api/approvals") {
        const body = await readJson(req);
        const callId = typeof body["callId"] === "string" ? body["callId"] : "";
        const approved = body["approved"] === true;
        if (callId.length === 0) return send(res, 400, { error: "callId required" });
        // "Allow for the rest of this conversation": worth doing before the resolve, so a
        // run that resumes immediately already sees the grant. `all` broadens the grant from
        // the call's risk class to the whole conversation (high-risk classes still ask).
        const pending = listApprovals().find((entry) => entry.callId === callId);
        const blanket = body["all"] === true;
        if (approved && pending?.grantKey !== undefined && (blanket || body["session"] === true)) {
          const conversationId = Number(body["conversationId"] ?? pending.conversationId ?? 0);
          if (conversationId > 0) await runtime.grantSession(conversationId, blanket ? BLANKET : pending.grantKey);
        }
        const handled = resolveApproval(callId, approved, "client");
        return send(res, handled ? 200 : 404, { ok: handled });
      }

      if (req.method === "GET" && path === "/api/git") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const worktree = await dirFor(conversationId);
        const projectPath = await runtime.projectPathOf(conversationId);
        const base = await runtime.baseBranchOf(conversationId);
        const [commits, branchList, remote] = await Promise.all([
          commitLog(worktree, projectPath, Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 100), base),
          branches(projectPath),
          remoteInfo(projectPath),
        ]);
        const head = await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
        return send(res, 200, {
          worktree,
          branch: head.trim(),
          base,
          origin: await runtime.originBranchOf(conversationId).catch(() => undefined),
          commits,
          branches: branchList,
          remote,
          compareUrl: compareUrl(remote, base.trim(), head.trim()),
        });
      }

      if (req.method === "POST" && path === "/api/git/base") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        const branch = typeof body["base"] === "string" ? (body["base"] as string).trim() : "";
        if (conversationId === undefined || branch.length === 0) {
          return send(res, 400, { error: "conversationId and base required" });
        }
        await runtime.setBaseBranch(conversationId, branch);
        return send(res, 200, { ok: true, base: branch });
      }

      if (req.method === "GET" && path === "/api/branches") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const projectPath = await runtime.projectPathOf(conversationId);
        const worktree = await dirFor(conversationId);
        const base = await runtime.baseBranchOf(conversationId);
        const current = (await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
        const listing = await listBranches(projectPath, { base: base.trim(), current });
        // named is what a person typed for this chat, which differs from the derived
        // default and is what every other project's checkout of this chat will use.
        const named = (await runtime.branchOf(conversationId)) ?? "";
        // projectId is what a workflow edit is addressed to; the path is not an id.
        const projectId = await runtime.projectOfConversation(conversationId);
        return send(res, 200, { project: projectPath, projectId, worktree, named, ...listing });
      }

      if (req.method === "POST" && path === "/api/branch") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
        const name = typeof body["name"] === "string" ? (body["name"] as string).trim() : "";
        if (name.length === 0) return send(res, 400, { error: "name required" });
        const projectPath = await runtime.projectPathOf(conversationId);
        const base = (await runtime.baseBranchOf(conversationId)).trim();
        if (action === "create") {
          const from = typeof body["from"] === "string" ? (body["from"] as string).trim() : "";
          const result = await createBranch(projectPath, name, { from, base });
          log("http", "branch create", { conversationId, name, status: result.status });
          return send(res, 200, result);
        }
        if (action === "delete") {
          const result = await deleteBranch(projectPath, name, { base });
          log("http", "branch delete", { conversationId, name, status: result.status });
          return send(res, 200, result);
        }
        return send(res, 400, { error: "unknown action" });
      }

      // The merge request of the chat's branch. Only the GitLab remote is served:
      // glab is logged in to a specific host, and guessing at others would send a
      // token somewhere it does not belong.
      if (req.method === "GET" && path === "/api/mr") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const projectPath = await runtime.projectPathOf(conversationId);
        const worktree = await dirFor(conversationId);
        const branch = (await gitBranchOf(worktree)).trim();
        const base = (await runtime.baseBranchOf(conversationId)).trim();
        const remote = await remoteInfo(projectPath);
        const where = { project: projectPath, worktree, branch, base, remote };
        if (remote.kind !== "gitlab") {
          return send(res, 200, { ...where, status: remote.kind === "none" ? "no-remote" : "not-gitlab" });
        }
        if (branch.length === 0 || branch === "HEAD") return send(res, 200, { ...where, status: "detached" });
        const lookup = await findMergeRequest(projectPath, branch);
        return send(res, 200, { ...where, ...lookup });
      }

      if (req.method === "POST" && path === "/api/mr") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
        const projectPath = await runtime.projectPathOf(conversationId);
        const worktree = await dirFor(conversationId);
        const branch = (await gitBranchOf(worktree)).trim();
        const base = (await runtime.baseBranchOf(conversationId)).trim();
        if (action === "create") {
          const title = typeof body["title"] === "string" ? (body["title"] as string).trim() : "";
          const text = typeof body["body"] === "string" ? (body["body"] as string) : undefined;
          if (branch.length === 0 || branch === "HEAD") return send(res, 400, { error: "detached head" });
          const target = typeof body["target"] === "string" ? (body["target"] as string).trim() : base;
          const created = await createMergeRequest(projectPath, {
            source: branch,
            target: target.length > 0 ? target : base,
            title: title.length > 0 ? title : branch,
            body: text,
            draft: body["draft"] === true,
          });
          log("http", "mr create", { conversationId, branch, status: created.status });
          return send(res, 200, created);
        }
        if (action === "merge") {
          const iid = Number(body["iid"]);
          const merged = await mergeMergeRequest(projectPath, iid, {
            squash: body["squash"] === true,
            removeSource: body["removeSource"] === true,
          });
          log("http", "mr merge", { conversationId, iid, status: merged.status });
          return send(res, 200, merged);
        }
        return send(res, 400, { error: "unknown action" });
      }

      if (req.method === "GET" && path === "/api/pipeline") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        if (!Number.isFinite(conversationId)) return send(res, 400, { error: "conversationId required" });
        const projectPath = await runtime.projectPathOf(conversationId);
        const worktree = await dirFor(conversationId);
        const branch = (await gitBranchOf(worktree)).trim();
        if (branch.length === 0 || branch === "HEAD") {
          return send(res, 200, { project: projectPath, worktree, branch, status: "detached" });
        }
        const lookup = await pipelineWithJobs(projectPath, branch);
        return send(res, 200, { worktree, ...lookup });
      }

      if (req.method === "GET" && path === "/api/job") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        const jobId = Number(url.searchParams.get("jobId"));
        const tail = Number(url.searchParams.get("tail") ?? "80");
        if (!Number.isFinite(conversationId) || !Number.isFinite(jobId)) {
          return send(res, 400, { error: "conversationId and jobId required" });
        }
        const trace = await jobTrace(await runtime.projectPathOf(conversationId), jobId, Number.isFinite(tail) ? tail : 80);
        return send(res, 200, { jobId, ...trace });
      }

      if (req.method === "POST" && path === "/api/pipeline") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const action = body["action"] === "cancel" ? "cancel" : "retry";
        const jobId = Number(body["jobId"]);
        const pipelineId = Number(body["pipelineId"]);
        const wrote = await retryWork(await runtime.projectPathOf(conversationId), {
          action,
          jobId: Number.isFinite(jobId) && jobId > 0 ? jobId : undefined,
          pipelineId: Number.isFinite(pipelineId) && pipelineId > 0 ? pipelineId : undefined,
        });
        log("http", "pipeline write", { conversationId, action, jobId, pipelineId, status: wrote.status });
        return send(res, 200, wrote);
      }

      if (req.method === "GET" && path === "/api/git/diff") {
        const conversationId = Number(url.searchParams.get("conversationId"));
        const hash = url.searchParams.get("hash") ?? "";
        if (!Number.isFinite(conversationId) || !/^[0-9a-f]{6,40}$/i.test(hash)) {
          return send(res, 400, { error: "conversationId and hash required" });
        }
        const diff = await commitDiff(await dirFor(conversationId), hash);
        return send(res, 200, { hash, diff });
      }

      if (req.method === "POST" && path === "/api/git/push") {
        const body = await readJson(req);
        const conversationId = conversationIdOf(body);
        if (conversationId === undefined) return send(res, 400, { error: "conversationId required" });
        const worktree = await dirFor(conversationId);
        const projectPath = await runtime.projectPathOf(conversationId);
        const branch =
          (await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() ||
          worktreePaths(projectPath, conversationId).branch;
        const result = await pushBranch(worktree, projectPath, branch, {
          dryRun: body["dryRun"] === true,
          base: await runtime.baseBranchOf(conversationId),
        });
        return send(res, 200, result);
      }

      if (req.method === "GET" && path === "/api/tasks") {
        const inspection = await runtime.harness.inspect(context);
        const spend = (await runtime.harness.snapshot(TaskSpend, context).catch(() => undefined))?.tasks ?? {};
        return send(res, 200, {
          tasks: inspection.tasks.map((task) =>
            buildTask({
              id: task.record.id,
              kind: task.record.kind,
              conversationId: task.record.conversationId,
              owner: task.record.owner,
              background: task.record.background === true,
              state: (task.state as unknown as { kind?: string }).kind ?? "?",
              // Sleeping tasks know when they wake; reminders carry their own text.
              until: (task.state as unknown as { until?: number }).until,
              title: taskTitle(task.record.kind, task.record.input),
              // When the harness took the work, so the window can time the turn it
              // is watching instead of guessing from the last commit.
              startedAt: (task.record as unknown as { startedAt?: number }).startedAt,
              // What the task's last run cost, for the rows nobody watches go by.
              spend: spend[String(task.record.id)],
            }),
          ),
        });
      }

      if (req.method === "GET" && path === "/api/task") {
        // One task in detail: what it is doing, what it was asked, and where it lives.
        const id = Number(url.searchParams.get("id"));
        if (!Number.isFinite(id)) return send(res, 400, { error: "id required" });
        const record = await runtime.harness.getTask(id as never, context);
        if (record === undefined) return send(res, 404, { error: "no such task" });
        const state = record.state as unknown as { status?: string; kind?: string; phase?: string; until?: number };
        return send(res, 200, {
          id: record.id,
          kind: record.kind,
          conversationId: record.conversationId,
          owner: record.owner ?? null,
          background: record.background === true,
          abortRequested: record.abortRequested === true,
          status: state.status ?? state.kind ?? "?",
          phase: state.phase ?? null,
          until: state.until ?? null,
          title: taskTitle(record.kind, record.input),
          input: record.input ?? null,
          outcome: (record as unknown as { outcome?: unknown }).outcome ?? null,
          // A running task has no outcome yet; its children are where the work (and any sign of life)
          // actually is.
          subAgents: subAgentActivity(config.dbPath, id),
          activeTools: activeToolCalls(),
        });
      }

      if (req.method === "GET" && path === "/api/task/log") {
        // What the task did, in order. The dialog could already say what it was asked and how it
        // ended, but a pipeline that broke at 03:40 could only be read by opening the child's chat —
        // and the child's chat is not in the rail. Read-only: the store is the record.
        const id = Number(url.searchParams.get("id"));
        if (!Number.isFinite(id)) return send(res, 400, { error: "id required" });
        const record = await runtime.harness.getTask(id as never, context);
        if (record === undefined) return send(res, 404, { error: "no such task" });
        const conversationId = (record as unknown as { conversationId?: number }).conversationId;
        return send(res, 200, { id, stages: taskLog(config.dbPath, id, conversationId ?? null) });
      }

      if (req.method === "GET" && path === "/api/tools/active") {
        return send(res, 200, { tools: activeToolCalls() });
      }

      if (req.method === "POST" && path === "/api/worktrees/prune") {
        const body = await readJson(req);
        const days = typeof body["days"] === "number" && Number.isFinite(body["days"]) && body["days"] >= 0
          ? body["days"]
          : undefined;
        const result = await runtime.reclaimOrphans(days);
        return send(res, 200, result);
      }

      if (req.method === "POST" && path === "/api/task/cancel") {
        const body = await readJson(req);
        const id = Number(body["id"]);
        if (!Number.isFinite(id)) return send(res, 400, { error: "id required" });
        await runtime.harness.abortTask(id as never, context);
        log("http", "task cancelled", { id });
        return send(res, 200, { ok: true, id });
      }

      if (req.method === "POST" && path === "/api/task/interrupt-tool") {
        const body = await readJson(req);
        const callId = typeof body["callId"] === "string" ? body["callId"].trim() : "";
        if (!callId) return send(res, 400, { error: "callId required" });
        const ok = interruptToolCall(callId);
        if (ok) log("http", "tool call interrupted", { callId });
        return send(res, ok ? 200 : 404, { ok, callId });
      }

      if (req.method === "POST" && path === "/api/task/reschedule") {
        // Moving a routine's clock replaces it: a sleeping task's deadline belongs to the sleep it is
        // in, and the ledger has no way to rewrite one. The replacement keeps the text, the chat and
        // the watch baseline, so the only thing that changes is when it fires next.
        const body = await readJson(req);
        const id = Number(body["id"]);
        if (!Number.isFinite(id)) return send(res, 400, { error: "id required" });
        const record = await runtime.harness.getTask(id as never, context);
        if (record === undefined) return send(res, 404, { error: "no such task" });
        if (record.kind !== "app.routine") return send(res, 400, { error: "only a routine has a schedule" });
        const state = record.state as unknown as { status?: string; kind?: string };
        const status = state.status ?? state.kind ?? "";
        if (status !== "sleeping" && status !== "waiting" && status !== "pending") {
          return send(res, 409, { error: "it is running — change the schedule after this round ends" });
        }
        const schedule = parseSchedule(String(body["schedule"] ?? ""));
        if (typeof schedule === "string") return send(res, 400, { error: schedule });
        const input = record.input as Record<string, unknown>;
        const conversationId = record.conversationId;
        await runtime.harness.abortTask(id as never, context);
        const newId = await runtime.harness.commit(
          (tx) =>
            tx.createTask(Routine, { ...input, schedule, anchor: Date.now() } as never, {
              ownership: { kind: "conversation" },
              background: true,
              conversationId,
            }),
          context,
        );
        log("http", "routine rescheduled", { from: id, to: String(newId) });
        return send(res, 200, { ok: true, id: newId });
      }

      if (req.method === "GET" && path === "/api/access") {
        // Who may use which chat, as the agent actually resolved it: one row per chat, with the
        // conversation it maps to and the title a person would recognise.
        const access = await chatAccess(runtime.harness, context);
        const mapping = await runtime.harness.snapshot(ChatsToken, context).catch(() => undefined);
        const meta: Record<string, { title?: string; chatName?: string; chatOwner?: string; members?: number }> = await surfaceMeta(
          runtime.harness,
          context,
        ).catch(() => ({}));
        const chats = Object.entries(access)
          .map(([chatId, level]) => ({
            chatId,
            level,
            conversationId: mapping?.chats[chatId],
            title: meta[chatId]?.title,
            chatName: meta[chatId]?.chatName,
            chatOwner: meta[chatId]?.chatOwner,
            members: meta[chatId]?.members,
          }))
          .sort((left, right) => left.level.localeCompare(right.level) || left.chatId.localeCompare(right.chatId));
        return send(res, 200, {
          chats,
          envChats: config.feishu.allowedChatIds,
          ownerChat: await ownerChatId(runtime.harness, context).catch(() => undefined),
        });
      }

      if (req.method === "POST" && path === "/api/access") {
        // Setting a chat's level is an owner decision; the CLI carries the same token as every
        // other route, so this is no more exposed than `durable access` is.
        const body = await readJson(req);
        const chatId = typeof body["chatId"] === "string" ? body["chatId"].trim() : "";
        const level = typeof body["level"] === "string" ? body["level"].trim() : "";
        const levels: ChatLevel[] = ["closed", "owner", "group"];
        if (chatId.length === 0) return send(res, 400, { error: "chatId required" });
        if (!levels.includes(level as ChatLevel)) return send(res, 400, { error: `level must be one of ${levels.join(" / ")}` });
        await setChatLevel(runtime.harness, context, chatId, level as ChatLevel);
        log("http", "chat level set", { chatId, level });
        return send(res, 200, { chatId, level });
      }

      if (req.method === "GET" && path === "/api/audit") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
        return send(res, 200, { events: await recent(runtime.harness, context, limit) });
      }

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

  const wss = new WebSocketServer({ noServer: true });
  const watches = new Map<WebSocket, () => Promise<void>>();

  server.on("upgrade", async (req, socket, head) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/ws") return socket.destroy();
      if (!tokenMatches(bearer(req) || url.searchParams.get("token") || "")) return socket.destroy();
      const id = Number(url.searchParams.get("conversationId"));
      const conversation = await resolveConversation(Number.isFinite(id) ? id : undefined);
      if (conversation === undefined) return socket.destroy();

      // Opt-in only, and deliberately not `Boolean(param)`: `ops=0` means off.
      const opsOnly = url.searchParams.get("ops") === "1";
      wss.handleUpgrade(req, socket, head, (ws) => {
        void attach(ws, conversation, opsOnly);
      });
    } catch (error) {
      logError("ws", "upgrade failed", error);
      socket.destroy();
    }
  });

  async function attach(ws: WebSocket, conversation: Conversation, opsOnly: boolean): Promise<void> {
    // One watch per socket: first frame is the current view, then every commit.
    //
    // What each frame carries:
    // - first frame, both modes: the full view. Without `?ops=1` it is the only shape a
    //   client has ever seen; with it, this is the baseline every later delta applies to.
    // - `?ops=1` commits: `{type:"ops", ops}` and nothing else. An empty delta is not sent
    //   at all — the commit touched only documents the client does not project, so its
    //   view is unchanged and a frame would only buy a round of pointless work.
    // - no `?ops=1`: `{type:"value", value, ops}`, byte-identical to before this flag.
    //
    // Fallback to a full view is only the first frame and a missing delta (a producer that
    // sends no usable ops array). A mid-stream `["r", value]` stays an ops frame: the
    // client applies it as a root replacement, so it needs no special case here.
    //
    // A reconnect is a new socket and therefore a new attach, which always pushes the
    // current view first. That is the single place a delta lost with a dropped socket gets
    // repaired, so the protocol needs no sequence numbers or backfill.
    const watch = await conversation.watch(context);
    const sendJson = (frame: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    sendJson(opsOnly ? { type: "value", value: watch.value } : { type: "value", value: watch.value, ops: [] });

    watch.start(async (call) => {
      if (call.kind !== "value") return;
      if (!opsOnly) {
        sendJson({ type: "value", value: call.value, ops: call.ops ?? [] });
        return;
      }
      const ops = call.ops;
      if (!Array.isArray(ops)) {
        // No delta to apply. A full frame is the only safe fallback: an ops frame is
        // meaningless without one, and silently dropping the commit would leave the
        // client stale until the next reconnect.
        sendJson({ type: "value", value: call.value, ops: [] });
        return;
      }
      if (ops.length === 0) return;
      sendJson({ type: "ops", ops });
    });

    const stop = async () => {
      watches.delete(ws);
      await watch.stop().catch(() => {});
    };
    watches.set(ws, stop);
    ws.on("close", () => void stop());
    ws.on("error", () => void stop());
    log("http", "client attached", { conversationId: conversation.id as unknown as number });
  }

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  log("http", `client bridge listening`, { url: `http://${host}:${boundPort}`, auth: config.http.token.length > 0 });

  return {
    port: boundPort,
    close: async () => {
      for (const stop of watches.values()) await stop();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

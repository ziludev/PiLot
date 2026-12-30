
import { ChatsToken } from "../runtime-types.ts";
import { getFeishuStatus, stopConversation } from "../feishu/bridge.ts";
import { startTurn } from "../core/channel.ts";
import { listApprovals } from "../core/approvals.ts";
import { activeToolCalls } from "../toolbox/client.ts";
import { log, logError } from "../log.ts";
import { config } from "../config.ts";
import { healthReport } from "./health.ts";
import { buildOutboxPayload, buildTasksPayload } from "./tasks.ts";

import { lastStops } from "../core/turn-status.ts";



import { surfaceMeta } from "../core/surface-meta.ts";
import { ownerChatId } from "../core/access.ts";








import { ConversationProjectDoc } from "../runtime/projects.ts";
import { Agents } from "../extensions/agents.ts";
import { clearPendingClarify, getPendingClarify } from "../extensions/clarify.ts";
import { peekDone } from "../extensions/done.ts";
import { HandoffDoc } from "../extensions/handoff.ts";
import { LedgerDoc } from "../extensions/ledger.ts";
import { pendingPages } from "../extensions/pages.ts";


import { topicTitle, type ThreadInfo } from "../core/threads.ts";
import { surfaceKind } from "../core/surface-id.ts";

import { buildEntry, buildProject, buildSurface, cacheSummary } from "./wire.ts";
import { taskTitle } from "../core/task-title.ts";
import { turnEnded, turnStarted } from "../extensions/turn-lifecycle.ts";
import { conversationIdOf, entryText, readJson, reply } from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { idNumber, toConversationId, toEntryId } from "../ids.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}


/** A conversation's first user message never changes, so its derived fallback title is cacheable. */
const MAX_FIRST_TITLES = 500;
const firstUserTitles = new Map<number, string>();

function rememberFirstTitle(conversationId: number, title: string): void {
  if (title.length === 0) return;
  if (firstUserTitles.size >= MAX_FIRST_TITLES) {
    const oldest = firstUserTitles.keys().next().value;
    if (oldest !== undefined) firstUserTitles.delete(oldest);
  }
  firstUserTitles.delete(conversationId);
  firstUserTitles.set(conversationId, title);
}

export async function buildStatePayload(
  c: ServerRouteContext,
  shared?: {
    inspection?: Awaited<ReturnType<ServerRouteContext["runtime"]["harness"]["inspect"]>>;
    chats?: { chats: Record<string, number> };
  },
) {
  const { runtime, context, usageOf, latestAsk } = c;
  const [inspection, usage, projects, chatsDoc, metaDoc, threadsDoc, projectDoc] = await Promise.all([
    shared?.inspection ?? runtime.harness.inspect(context),
    runtime.harness.usage(context),
    runtime.projects(),
    shared?.chats ??
      runtime.harness.snapshot(ChatsToken, context).catch((error: unknown) => {
        logError("http", "chat token snapshot lookup failed", error);
        return undefined;
      }),
    surfaceMeta(runtime.harness, context).catch((error: unknown) => {
      logError("http", "could not read surface meta for state", error);
      return {};
    }),
    runtime.threads().catch((error: unknown) => {
      logError("server", "could not read thread index", error);
      return {} as Record<string, ThreadInfo>;
    }),
    runtime.harness.snapshot(ConversationProjectDoc, context).catch((error: unknown) => {
      logError("http", "conversation project snapshot lookup failed", error);
      return undefined;
    }),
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
      const kind = surfaceKind(surfaceId);
      const own = meta[surfaceId];
      const ownTitle = own?.title;
      const convId = idNumber(conversationId);
      let title = ownTitle ?? "";
      if (title.length === 0) {
        const cached = firstUserTitles.get(convId);
        if (cached !== undefined) {
          title = cached;
        } else {
          const conversation = await runtime.harness
            .conversation(toConversationId(conversationId), context)
            .catch((error: unknown) => {
              logError("http", "surface conversation lookup failed", error);
              return undefined;
            });
          if (conversation !== undefined) {
            title = await conversation
              .entries({ order: "ascending" }, 12, undefined, context)
              .then((page) => {
                const first = page.items.find((entry) => entry.kind === "pi.user");
                return first === undefined ? "" : topicTitle(entryText(first.model));
              })
              .catch((error: unknown) => {
                logError("http", "could not read first user entry for title", error);
                return "";
              });
            rememberFirstTitle(convId, title);
          }
        }
      }
      const spend = await usageOf(conversationId).catch((error: unknown) => {
        logError("http", "could not read surface usage", error);
        return { cost: 0, tokens: 0 };
      });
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
        title,
        archived: own?.archived === true,
        // What the rail files this chat under: 群聊, 话题, 私聊, or 其他 when the
        // bridge has never heard from the chat and so never asked Feishu what it is.
        chatType: own?.chatType,
        topic: own?.topic === true,
        projectId: projectByConv[String(conversationId)],
        lastStop: stops.get(convId),
      });
    }),
  );
  // A topic fork shares its parent's surface, so the chat map only ever names the
  // parent. List the forks too, in parallel, or the client cannot read what the bot said.
  const listed = new Set(surfaces.map((surface) => surface.conversationId));
  const forkSurfaces = await Promise.all(
    Object.entries(threads).map(async ([id, info]) => {
      const conversationId = Number(id);
      if (listed.has(conversationId) || info.surfaceId === undefined) return undefined;
      const conversation = await runtime.harness
        .conversation(toConversationId(conversationId), context)
        .catch((error: unknown) => {
          logError("http", "topic fork conversation lookup failed", error);
          return undefined;
        });
      if (conversation === undefined) return undefined;
      const title = info.title ?? (await latestAsk(conversationId, conversation));
      const spend = await usageOf(conversationId).catch((error: unknown) => {
        logError("http", "could not read topic fork usage", error);
        return { cost: 0, tokens: 0 };
      });
      const own = meta[info.surfaceId];
      return buildSurface({
        surfaceId: info.surfaceId,
        conversationId,
        kind: surfaceKind(info.surfaceId),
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
      });
    }),
  );
  for (const fork of forkSurfaces) {
    if (fork !== undefined) surfaces.push(fork);
  }

  return {
    feishu: getFeishuStatus(),
    projects: projects.map(buildProject),
    surfaces,
    tasks: inspection.tasks.map((task) => ({
      id: task.record.id,
      kind: task.record.kind,
      conversationId: task.record.conversationId,
      background: task.record.background === true,
      state: typeof stateOf(task.state)["kind"] === "string" ? String(stateOf(task.state)["kind"]) : "?",
      // Sleeping tasks know when they wake; reminders carry their own text.
      until: typeof stateOf(task.state)["until"] === "number" ? Number(stateOf(task.state)["until"]) : undefined,
      title: taskTitle(task.record.kind, task.record.input),
    })),
    // Derived, because the ledger keeps uncached and cached prompt tokens apart.
    cache: cacheSummary(usage),
    usage,
  };
}

export async function handleChatRoutes(c: ServerRouteContext): Promise<boolean> {
  const { runtime, context, req, res, url, path, startedAt, resolveConversation, countTurns, usageOf, latestAsk } = c;
if (req.method === "GET" && path === "/api/snapshot") {
  // Single round-trip replacement for the desktop client's 6-endpoint refresh, sharing one inspect().
  const [inspection, chatsDoc] = await Promise.all([
    runtime.harness.inspect(context),
    runtime.harness.snapshot(ChatsToken, context).catch((error: unknown) => {
      logError("http", "chat token snapshot lookup failed for snapshot", error);
      return undefined;
    }),
  ]);
  const chats = chatsDoc as { chats: Record<string, number> } | undefined;
  const [state, tasks, health, outbox] = await Promise.all([
    buildStatePayload(c, { inspection, chats }),
    buildTasksPayload(runtime, context, inspection),
    healthReport(runtime, context, startedAt, Date.now(), { inspection, chats }),
    buildOutboxPayload(runtime, context),
  ]);
  return reply(res, 200, {
    state,
    tasks: tasks.tasks,
    approvals: listApprovals(),
    activeTools: activeToolCalls(),
    health,
    outbox,
  });
}
if (req.method === "GET" && path === "/api/state") {
  return reply(res, 200, await buildStatePayload(c));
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
  return reply(res, 200, { conversationId: idNumber(conversation.id), surfaceId });
}
if (req.method === "GET" && path === "/api/conversation") {
  const id = Number(url.searchParams.get("id"));
  const conversation = await resolveConversation(Number.isFinite(id) ? id : undefined);
  if (conversation === undefined) return reply(res, 404, { error: "no such conversation" });
  // Newest N, then flipped: `limit` must cut the tail, not the head.
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500);
  // `before` pages backwards: the client reads a chat in pages of entries,
  // oldest page last, instead of a chat always ending at its 200th entry.
  const before = Number(url.searchParams.get("before") ?? 0);
  // One entry past the page says whether another page waits behind it;
  // the extra entry is dropped below, so `limit` still means `limit`.
  const page = await conversation.entries(
    before > 0
      ? { order: "descending", maxEntryId: toEntryId(before - 1) }
      : { order: "descending" },
    limit + 1,
    undefined,
    context,
  );
  const hasMore = page.items.length > limit;
  const newestFirst = [...page.items.slice(0, limit)].reverse();
  const conversationId = idNumber(conversation.id);
  const agent = await conversation.agent(context).catch((error: unknown) => { logError("http", "conversation agent lookup failed", error); return undefined; });
  const waits = await runtime.approvalWaits(conversationId).catch((error: unknown) => { logError("http", "could not read approval waits", error); return []; });
  const spend = await usageOf(conversationId).catch((error: unknown) => { logError("http", "could not read conversation usage", error); return { cost: 0, tokens: 0 }; });
  const [ledgerDoc, handoffDoc, agentsDoc] = await Promise.all([
    runtime.harness.snapshot(LedgerDoc, context).catch((error: unknown) => {
      logError("server", "could not read ledger snapshot", error);
      return undefined;
    }),
    runtime.harness.snapshot(HandoffDoc, context).catch((error: unknown) => {
      logError("server", "could not read handoff snapshot", error);
      return undefined;
    }),
    runtime.harness.snapshot(Agents, toConversationId(conversationId), context).catch((error: unknown) => {
      logError("server", "could not read agents snapshot", error);
      return undefined;
    }),
  ]);
  const pendingClarify = getPendingClarify(conversationId);
  const done = peekDone(conversationId);
  return reply(res, 200, {
    conversationId,
    // Another page waits behind this one: the client offers to read it.
    hasMore,
    approvalWaits: waits,
    usage: { ...spend, turns: await countTurns(conversationId) },
    model: agent?.model ?? null,
    thinkingLevel: agent?.thinkingLevel ?? null,
    ledger: ledgerDoc?.byConversation[String(conversationId)] ?? null,
    handoff: handoffDoc?.byConversation[String(conversationId)] ?? null,
    agents: Object.entries(agentsDoc?.agents ?? {}).map(([name, record]) => ({
      name,
      role: record.role,
      conversationId: record.conversationId,
      status: record.status,
      current: record.current ?? null,
      last: record.last ?? null,
      updatedAt: record.updatedAt,
    })),
    pendingClarify:
      pendingClarify === undefined
        ? null
        : { question: pendingClarify.question, options: pendingClarify.options, at: pendingClarify.at },
    pendingPages: pendingPages(conversationId).map((page) => ({
      token: page.token,
      title: page.title,
      hint: page.hint,
      kind: page.kind,
      url: page.url,
      at: page.at,
    })),
    doneClaim: done === undefined ? null : { met: done.met, why: done.why, at: done.at },
    entries: newestFirst.map((entry) =>
      buildEntry({
        id: idNumber(entry.id),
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
  if (conversation === undefined) return reply(res, 404, { error: "no such conversation" });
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
  if (text.trim().length === 0 && images.length === 0) return reply(res, 400, { error: "empty text" });
  const mode = body["mode"];
  const whenBusy = mode === "steer" ? "steer" : mode === "reject" ? "reject" : "followUp";
  const content =
    images.length === 0
      ? text
      : [{ type: "text" as const, text: text.length > 0 ? text : "看看这几张图。" }, ...images];
  // The client sends one id per user action: a retried POST then returns the submission it
  // already created instead of writing a second one (pi-durable dedupes on requestId).
  const requestId = typeof body["requestId"] === "string" ? body["requestId"].trim().slice(0, 64) : "";
  const conversationIdNum = idNumber(conversation.id);
  turnStarted(conversationIdNum);
  let submission: Awaited<ReturnType<typeof conversation.submit>>;
  try {
    submission = await conversation.submit(
      { type: "input", content, whenBusy, ...(requestId.length > 0 ? { requestId } : {}) },
      context,
    );
  } catch (error) {
    turnEnded(conversationIdNum);
    throw error;
  }
  clearPendingClarify(conversationIdNum);
  // The CLI has no reliable way to know when a run ended otherwise; let it wait
  // here rather than poll the view for a busy/idle transition it can miss.
  if (body["wait"] === true) {
    try {
      const settled = await submission.wait(context);
      const answer =
        settled.status === "done" && settled.answer !== undefined
          ? await runtime.answerText(conversation, settled.answer, settled.entry)
          : "";
      return reply(res, 200, {
        submissionId: idNumber(submission.id),
        status: settled.status,
        reason: settled.reason ?? null,
        answer,
      });
    } finally {
      turnEnded(conversationIdNum);
    }
  }
  void submission.wait(context).then(
    () => turnEnded(conversationIdNum),
    () => turnEnded(conversationIdNum),
  );
  return reply(res, 200, { submissionId: idNumber(submission.id) });
}
if (req.method === "POST" && (path === "/api/hook" || path.startsWith("/api/hook/"))) {
  const body = await readJson(req);
  const name = path === "/api/hook" ? "hook" : path.slice("/api/hook/".length).slice(0, 40) || "hook";
  const text = typeof body["text"] === "string" ? body["text"].trim() : "";
  if (text.length === 0) return reply(res, 400, { error: "text required" });
  const chatId =
    typeof body["chatId"] === "string" && body["chatId"].length > 0
      ? body["chatId"]
      : await ownerChatId(runtime.harness, context);
  if (chatId === undefined) return reply(res, 503, { error: "no owner chat yet: say something to the bot once" });
  // A caller that retries sends its own key; a keyless hook is one-shot by design.
  const key = `hook:${name}:${typeof body["key"] === "string" ? body["key"].slice(0, 60) : Date.now()}`;
  log("http", "hook received", { name, chatId, key });
  // 202, not 200: the turn runs for minutes, the hook must not hold a caller's socket open.
  void startTurn(chatId, text, key).catch((error) => logError("http", "hook could not start a turn", error));
  return reply(res, 202, { ok: true, chatId, key });
}
if (req.method === "POST" && path === "/api/abort") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  const conversation = await resolveConversation(conversationId);
  if (conversation === undefined) return reply(res, 404, { error: "no such conversation" });
  // A waiting message is what the stop is for; nothing waiting, the run gets it. `all` is
  // the client's panic button: the run and the line behind it both go.
  const outcome = await stopConversation(runtime, conversationId as number, { all: body["all"] === true });
  return reply(res, 200, { ok: true, ...outcome });
}
if (req.method === "POST" && path === "/api/reset") {
  const body = await readJson(req);
  const conversation = await resolveConversation(conversationIdOf(body));
  if (conversation === undefined) return reply(res, 404, { error: "no such conversation" });
  await conversation.reset(typeof body["handoff"] === "string" ? (body["handoff"] as string) : undefined, context);
  return reply(res, 200, { ok: true });
}
  return false;
}

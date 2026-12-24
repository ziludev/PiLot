

import { ChatsToken } from "../runtime-types.ts";
import { handleGatewayEvent } from "../feishu/bridge.ts";
import { log, logError } from "../log.ts";
import { config } from "../config.ts";




import { surfaceMeta, updateSurfaceMeta } from "../core/surface-meta.ts";
import { ChatPolicy, chatAccess, memoryOwnerOf, ownerChatId, setChatLevel, type ChatLevel } from "../core/access.ts";
import { recent } from "../core/audit.ts";








import { addMemoryNote, ChatMemory, deleteMemoryNote, GlobalMemory, WorkMemory, type MemoryScope } from "../extensions/memory.ts";
import { healthReport } from "./health.ts";
import { healthKey, modelVerdicts, recordModelOutcome, type ModelVerdict } from "../runtime/model-health.ts";
import { probeModel } from "../runtime/model-probe.ts";



import { conversationIdOf, readJson, reply } from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { toConversationId } from "../ids.ts";


export async function handleAdminRoutes(c: ServerRouteContext): Promise<boolean> {
  const { runtime, context, req, res, url, path, startedAt, resolveConversation } = c;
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
  return reply(res, 200, answer ?? {});
}
if (req.method === "GET" && path === "/api/health") {
  // Never 5xx: the client reads a failed health check as "the agent is gone".
  return reply(res, 200, await healthReport(runtime, context, startedAt));
}
if (req.method === "GET" && path === "/api/projects") {
  return reply(res, 200, { projects: await runtime.projects() });
}
if (req.method === "POST" && path === "/api/projects") {
  const body = await readJson(req);
  const raw = typeof body["path"] === "string" ? (body["path"] as string).trim() : "";
  if (raw.length === 0) return reply(res, 400, { error: "path required" });
  const result = await runtime.addProject(raw);
  return reply(res, result.status === "added" || result.status === "exists" ? 200 : 400, result);
}
if (req.method === "POST" && path === "/api/projects/remove") {
  const body = await readJson(req);
  const id = typeof body["id"] === "string" ? (body["id"] as string).trim() : "";
  if (id.length === 0) return reply(res, 400, { error: "id required" });
  const result = await runtime.removeProject(id);
  if (result.status === "missing") return reply(res, 404, result);
  if (result.status === "builtin") return reply(res, 400, result);
  return reply(res, 200, result);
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
  if (surfaceId === undefined) return reply(res, 400, { error: "surfaceId or conversationId required" });
  const title = "title" in body ? (body["title"] === null ? null : String(body["title"])) : undefined;
  const archived = typeof body["archived"] === "boolean" ? (body["archived"] as boolean) : undefined;
  await updateSurfaceMeta(runtime.harness, context, surfaceId, { title, archived });
  return reply(res, 200, { ok: true, surfaceId });
}
if (req.method === "GET" && path === "/api/extensions") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  const rows = await runtime.extensions(conversationId);
  return reply(res, 200, { extensions: rows });
}
if (req.method === "POST" && path === "/api/extensions") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const name = typeof body["name"] === "string" ? (body["name"] as string) : "";
  if (name.length === 0) return reply(res, 400, { error: "name required" });
  const enabled = body["enabled"] === true;
  const result = await runtime.setExtension(conversationId, name, enabled);
  return reply(res, 200, result);
}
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
  return reply(res, 200, {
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
  if (provider.length === 0 || modelId.length === 0) return reply(res, 400, { error: "provider and modelId required" });
  const thinkingLevel = typeof body["thinkingLevel"] === "string" ? body["thinkingLevel"] : undefined;
  const refused = await checkModel(provider, modelId, body["force"] === true);
  // 422, not 200: a caller that only reads the status must not believe the switch happened.
  if (refused !== undefined) {
    return reply(res, 422, { error: `model ${provider}/${modelId} did not answer: ${refused}`, switched: false });
  }
  await runtime.setDefaultModel({ provider, modelId, thinkingLevel });
  return reply(res, 200, { ok: true, switched: true });
}
if (req.method === "POST" && path === "/api/model") {
  const body = await readJson(req);
  const conversation = await resolveConversation(conversationIdOf(body));
  if (conversation === undefined) return reply(res, 404, { error: "no such conversation" });
  const provider = typeof body["provider"] === "string" ? body["provider"] : "";
  const modelId = typeof body["modelId"] === "string" ? body["modelId"] : "";
  if (provider.length === 0 || modelId.length === 0) return reply(res, 400, { error: "provider and modelId required" });
  const thinkingLevel = typeof body["thinkingLevel"] === "string" ? body["thinkingLevel"] : undefined;
  const refused = await checkModel(provider, modelId, body["force"] === true);
  if (refused !== undefined) {
    return reply(res, 422, { error: `model ${provider}/${modelId} did not answer: ${refused}`, switched: false });
  }
  await runtime.setModel(conversation, { provider, modelId, thinkingLevel });
  log("http", "model switched", { conversationId: conversationIdOf(body), provider, modelId, thinkingLevel });
  return reply(res, 200, { ok: true, switched: true });
}
if (req.method === "GET" && path === "/api/usage-calendar") {
  const days = Math.min(Number(url.searchParams.get("days") ?? 120) || 120, 365);
  const calendar = await runtime.usageCalendar(days);
  return reply(res, 200, { days: calendar });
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
      ? await runtime.harness.snapshot(ChatPolicy, toConversationId(id), context).catch(() => undefined)
      : undefined;
  const owner = Number.isFinite(id) && id > 0 ? memoryOwnerOf(policy, id) : undefined;
  const chat =
    owner === undefined ? undefined : await runtime.harness.snapshot(ChatMemory, toConversationId(owner), context);
  return reply(res, 200, {
    global: global?.notes ?? [],
    work: work?.notes ?? [],
    chat: chat?.notes ?? [],
  });
}
if (req.method === "POST" && (path === "/api/memory/add" || path === "/api/memory/delete")) {
  const body = await readJson(req);
  const scope = body["scope"];
  if (scope !== "global" && scope !== "work" && scope !== "chat") {
    return reply(res, 400, { error: "scope must be global, work or chat" });
  }
  const rawText = typeof body["text"] === "string" ? body["text"] : "";
  if (rawText.trim().length === 0) return reply(res, 400, { error: "text required" });
  let conversationId = conversationIdOf(body);
  if (conversationId === undefined && scope === "chat") return reply(res, 400, { error: "conversationId required" });
  conversationId ??= 0;
  if (path === "/api/memory/add") {
    const result = await addMemoryNote(runtime.harness, context, conversationId, scope as MemoryScope, rawText);
    if (result.error !== undefined) return reply(res, 400, { error: result.error });
    return reply(res, 200, { ok: true, ...result });
  }
  const result = await deleteMemoryNote(runtime.harness, context, conversationId, scope as MemoryScope, rawText);
  if (!result.removed) return reply(res, 404, { error: "note not found", ...result });
  return reply(res, 200, { ok: true, ...result });
}
if (req.method === "POST" && path === "/api/memory/curate") {
  const body = await readJson(req);
  const hours = Number(body["hours"] ?? 24);
  const result = await runtime.curateMemory(Number.isFinite(hours) ? hours : 24);
  return reply(res, 200, result);
}
if (req.method === "POST" && path === "/api/memory/apply") {
  const body = await readJson(req);
  const accepted = Array.isArray(body["suggestions"])
    ? (body["suggestions"] as import("../runtime/curator.ts").Suggestion[])
    : [];
  const result = await runtime.applyMemorySuggestions(accepted);
  return reply(res, 200, result);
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
  return reply(res, 200, {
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
  if (chatId.length === 0) return reply(res, 400, { error: "chatId required" });
  if (!levels.includes(level as ChatLevel)) return reply(res, 400, { error: `level must be one of ${levels.join(" / ")}` });
  await setChatLevel(runtime.harness, context, chatId, level as ChatLevel);
  log("http", "chat level set", { chatId, level });
  return reply(res, 200, { chatId, level });
}
if (req.method === "GET" && path === "/api/audit") {
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
  return reply(res, 200, { events: await recent(runtime.harness, context, limit) });
}
  return false;
}

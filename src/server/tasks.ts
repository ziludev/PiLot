



import { log } from "../log.ts";
import { config } from "../config.ts";
import { subAgentActivity, taskLog } from "../activity.ts";

import { listApprovals, resolveApproval } from "../approvals.ts";
import { dead as deadLetters, discard as discardDead, pending as pendingOutbox, redrive } from "../outbox.ts";
import { sessionGrantKeys } from "../grants.ts";





import { deriveStages } from "../stages.ts";


import { activeToolCalls, interruptToolCall } from "../toolbox/client.ts";





import { TaskSpend } from "../spend.ts";
import { Routine, parseSchedule } from "../routines.ts";
import { buildTask } from "./wire.ts";
import { taskTitle } from "../task-title.ts";
import { execGit, readJson, reply } from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { toTaskId } from "../ids.ts";


export async function handleTasksRoutes(c: ServerRouteContext): Promise<boolean> {
  const { runtime, context, req, res, url, path, dirFor } = c;
if (req.method === "GET" && path === "/api/outbox") {
  const [waiting, dead] = await Promise.all([
    pendingOutbox(runtime.harness, context).catch(() => []),
    deadLetters(runtime.harness, context).catch(() => []),
  ]);
  return reply(res, 200, { pending: waiting, dead });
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
  return reply(res, moved === 0 ? 404 : 200, { moved });
}
if (req.method === "GET" && path === "/api/workflow") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  return reply(res, 200, { conversationId, workflow: await runtime.workflowOf(conversationId) });
}
if (req.method === "POST" && path === "/api/workflow") {
  const body = await readJson(req);
  const projectId = typeof body["projectId"] === "string" ? (body["projectId"] as string) : "";
  if (projectId.length === 0) return reply(res, 400, { error: "projectId required" });
  const patch: Record<string, unknown> = {};
  for (const key of ["origin", "testBase", "releaseTarget"]) {
    if (typeof body[key] === "string") patch[key] = (body[key] as string).trim();
  }
  if (typeof body["roundLimit"] === "number" && (body["roundLimit"] as number) > 0) patch["roundLimit"] = body["roundLimit"];
  const workflow = await runtime.setWorkflow(projectId, patch);
  return reply(res, 200, { projectId, workflow });
}
if (req.method === "GET" && path === "/api/stages") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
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
  return reply(res, 200, { project: projectPath, worktree, ...report });
}
if (req.method === "GET" && path === "/api/approvals") {
  return reply(res, 200, { approvals: listApprovals() });
}
if (req.method === "POST" && path === "/api/approvals") {
  const body = await readJson(req);
  const callId = typeof body["callId"] === "string" ? body["callId"] : "";
  const approved = body["approved"] === true;
  if (callId.length === 0) return reply(res, 400, { error: "callId required" });
  // "Allow for the rest of this conversation": worth doing before the resolve, so a
  // run that resumes immediately already sees the grant. `all` broadens the grant from
  // the call's risk class to the whole conversation (high-risk classes still ask).
  const pending = listApprovals().find((entry) => entry.callId === callId);
  const blanket = body["all"] === true;
  if (approved && pending?.grantKey !== undefined && (blanket || body["session"] === true)) {
    const conversationId = Number(body["conversationId"] ?? pending.conversationId ?? 0);
    if (conversationId > 0) {
      for (const key of sessionGrantKeys(blanket, pending.grantKey)) await runtime.grantSession(conversationId, key);
    }
  }
  const handled = resolveApproval(callId, approved, "client");
  return reply(res, handled ? 200 : 404, { ok: handled });
}
if (req.method === "GET" && path === "/api/tasks") {
  const inspection = await runtime.harness.inspect(context);
  const spend = (await runtime.harness.snapshot(TaskSpend, context).catch(() => undefined))?.tasks ?? {};
  return reply(res, 200, {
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
  if (!Number.isFinite(id)) return reply(res, 400, { error: "id required" });
  const record = await runtime.harness.getTask(toTaskId(id), context);
  if (record === undefined) return reply(res, 404, { error: "no such task" });
  const state = record.state as unknown as { status?: string; kind?: string; phase?: string; until?: number };
  return reply(res, 200, {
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
    outcome: (state as unknown as { outcome?: unknown }).outcome ?? null,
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
  if (!Number.isFinite(id)) return reply(res, 400, { error: "id required" });
  const record = await runtime.harness.getTask(toTaskId(id), context);
  if (record === undefined) return reply(res, 404, { error: "no such task" });
  const conversationId = (record as unknown as { conversationId?: number }).conversationId;
  return reply(res, 200, { id, stages: taskLog(config.dbPath, id, conversationId ?? null) });
}
if (req.method === "GET" && path === "/api/tools/active") {
  return reply(res, 200, { tools: activeToolCalls() });
}
if (req.method === "POST" && path === "/api/task/cancel") {
  const body = await readJson(req);
  const id = Number(body["id"]);
  if (!Number.isFinite(id)) return reply(res, 400, { error: "id required" });
  await runtime.harness.abortTask(toTaskId(id), context);
  log("http", "task cancelled", { id });
  return reply(res, 200, { ok: true, id });
}
if (req.method === "POST" && path === "/api/task/interrupt-tool") {
  const body = await readJson(req);
  const callId = typeof body["callId"] === "string" ? body["callId"].trim() : "";
  if (!callId) return reply(res, 400, { error: "callId required" });
  const ok = interruptToolCall(callId);
  if (ok) log("http", "tool call interrupted", { callId });
  return reply(res, ok ? 200 : 404, { ok, callId });
}
if (req.method === "POST" && path === "/api/task/reschedule") {
  // Moving a routine's clock replaces it: a sleeping task's deadline belongs to the sleep it is
  // in, and the ledger has no way to rewrite one. The replacement keeps the text, the chat and
  // the watch baseline, so the only thing that changes is when it fires next.
  const body = await readJson(req);
  const id = Number(body["id"]);
  if (!Number.isFinite(id)) return reply(res, 400, { error: "id required" });
  const record = await runtime.harness.getTask(toTaskId(id), context);
  if (record === undefined) return reply(res, 404, { error: "no such task" });
  if (record.kind !== "app.routine") return reply(res, 400, { error: "only a routine has a schedule" });
  const state = record.state as unknown as { status?: string; kind?: string };
  const status = state.status ?? state.kind ?? "";
  if (status !== "sleeping" && status !== "waiting" && status !== "pending") {
    return reply(res, 409, { error: "it is running — change the schedule after this round ends" });
  }
  const schedule = parseSchedule(String(body["schedule"] ?? ""));
  if (typeof schedule === "string") return reply(res, 400, { error: schedule });
  const input = record.input as Record<string, unknown>;
  const conversationId = record.conversationId;
  await runtime.harness.abortTask(toTaskId(id), context);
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
  return reply(res, 200, { ok: true, id: newId });
}
  return false;
}

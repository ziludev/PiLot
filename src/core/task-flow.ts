import type { SubAgentActivity, TaskLogStage, TaskLogStep } from "./activity.ts";
import { surfaceKindLabel } from "./surface-id.ts";
import type { ActiveToolCall } from "../toolbox/client.ts";

export type FlowNodeKind = "trigger" | "turn" | "stage" | "agent" | "tool" | "gate" | "output";
export type FlowNodeState = "pending" | "running" | "blocked" | "done" | "failed";

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  title: string;
  subtitle: string;
  state: FlowNodeState;
  conversationId: number | null;
  callId: string;
  startedAt: number | null;
  endedAt: number | null;
  elapsedMs: number;
  steps: number;
  lastLine: string;
  reads: string[];
  writes: string[];
}

export interface FlowEdge {
  from: string;
  to: string;
  label: string;
  active: boolean;
}

export interface TouchedFile {
  path: string;
  op: "read" | "write";
  by: string;
}

export interface TaskFlow {
  taskId: number;
  kind: string;
  title: string;
  status: string;
  conversationId: number;
  updatedAt: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  touchedFiles: TouchedFile[];
}

export interface FlowTask {
  id: number;
  kind: string;
  title?: string | null;
  status: string;
  phase?: string | null;
  conversationId: number;
  surfaceKind?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  outcome?: { status?: string } | null;
}

export interface FlowAgent {
  name: string;
  role: string;
  conversationId: number;
  status: string;
  current?: string | null;
  last?: string | null;
  updatedAt: number;
}

export interface FlowApproval {
  callId: string;
  tool: string;
  summary: string;
  reason?: string;
  conversationId?: number | null;
  createdAt: number;
}

export interface FlowPage {
  token: string;
  title: string;
  hint: string;
  kind: string;
  conversationId: number | null;
  at: number;
}

export interface FlowClarify {
  question: string;
  options: string[];
  at: number;
}

export interface FlowDone {
  met: boolean;
  why: string;
  at: number;
}

export interface TaskFlowInput {
  task: FlowTask;
  ledger?: { title: string; items: Array<{ text: string; done: boolean; blocked?: string }> } | null;
  subAgents?: SubAgentActivity[];
  stages?: TaskLogStage[];
  agents?: FlowAgent[];
  activeTools?: ActiveToolCall[];
  approvals?: FlowApproval[];
  pendingPages?: FlowPage[];
  pendingClarify?: FlowClarify | null;
  doneClaim?: FlowDone | null;
  now?: number;
}

const MAX_NODE_FILES = 20;
const MAX_TOUCHED_FILES = 40;
const MAX_LINE = 120;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_LINE ? flat : `${flat.slice(0, MAX_LINE)}…`;
}

function firstPath(args: string | undefined, label: string | undefined): string | undefined {
  if (args !== undefined && args.length > 0) {
    try {
      const parsed = JSON.parse(args) as { path?: unknown; file?: unknown };
      const raw = typeof parsed.path === "string" ? parsed.path : typeof parsed.file === "string" ? parsed.file : undefined;
      if (raw !== undefined && raw.trim().length > 0) return raw.trim();
    } catch (error: unknown) {
      // Arguments are display text; malformed JSON falls back to the row label.
      void error;
    }
  }
  const fallback = label?.trim();
  return fallback !== undefined && fallback.length > 0 ? fallback : undefined;
}

/** Files read and written by a stage's tool steps, deduplicated and capped for one card. */
export function extractTouchedFiles(steps: TaskLogStep[]): { reads: string[]; writes: string[] } {
  const reads: string[] = [];
  const writes: string[] = [];
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    const tool = (step.tool ?? "").toLowerCase();
    const op = tool === "read" ? "read" : tool === "write" || tool === "edit" ? "write" : undefined;
    if (op === undefined) continue;
    const path = firstPath(step.args, step.label);
    if (path === undefined) continue;
    const list = op === "read" ? reads : writes;
    if (!list.includes(path) && list.length < MAX_NODE_FILES) list.push(path);
  }
  return { reads, writes };
}

function elapsed(startedAt: number | null, endedAt: number | null, now: number): number {
  if (startedAt === null) return 0;
  if (endedAt !== null) return Math.max(0, endedAt - startedAt);
  return Math.max(0, now - startedAt);
}

function taskState(task: FlowTask): FlowNodeState {
  const outcome = task.outcome?.status;
  if (outcome !== undefined) return outcome === "completed" ? "done" : "failed";
  switch (task.status) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
    case "aborted":
    case "cancelled":
      return "failed";
    default:
      return "pending";
  }
}

function terminal(task: FlowTask): boolean {
  const outcome = task.outcome?.status;
  if (outcome !== undefined) return true;
  return task.status === "terminal" || task.status === "completed" || task.status === "failed" || task.status === "aborted" || task.status === "cancelled";
}

function triggerTitle(task: FlowTask): string {
  if (task.surfaceKind !== null && task.surfaceKind !== undefined) return surfaceKindLabel(task.surfaceKind);
  if (task.kind === "app.routine") return "定时任务";
  if (task.kind === "app.reminder") return "提醒";
  if (task.kind === "app.feature") return "功能任务";
  return "用户请求";
}

function stageState(activity: SubAgentActivity): FlowNodeState {
  switch (activity.state) {
    case "live":
      return "running";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

function filesLabel(node: FlowNode): string {
  const parts: string[] = [];
  if (node.writes.length > 0) parts.push(`写入 ${node.writes.length}`);
  if (node.reads.length > 0) parts.push(`读取 ${node.reads.length}`);
  return parts.length > 0 ? parts.join(" / ") : "阶段交接";
}

function latestStepSummary(steps: TaskLogStep[] | undefined): string | undefined {
  if (steps === undefined) return undefined;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step === undefined) continue;
    if (step.kind === "tool" && step.tool !== undefined && step.tool.length > 0) {
      const detail = firstPath(step.args, step.label) ?? "";
      return clip(detail.length > 0 ? `${step.tool} · ${detail}` : step.tool);
    }
    if (step.kind === "say" && step.text !== undefined && step.text.trim().length > 0) {
      return clip(step.text);
    }
  }
  return undefined;
}

function ledgerSubtitle(ledger: TaskFlowInput["ledger"], fallback: string): string {
  if (ledger === undefined || ledger === null || ledger.items.length === 0) return fallback;
  const done = ledger.items.filter((item) => item.done).length;
  const current = ledger.items.find((item) => !item.done) ?? ledger.items[ledger.items.length - 1];
  return `台账 ${done}/${ledger.items.length} · ${clip(current?.text ?? "")}`;
}

/** Build the live execution graph from the kernel's real task state. */
export function buildTaskFlow(input: TaskFlowInput): TaskFlow {
  const task = input.task;
  const now = input.now ?? Date.now();
  const state = taskState(task);
  const ended = terminal(task);
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const byId = new Map<string, FlowNode>();

  const addNode = (node: FlowNode): FlowNode => {
    nodes.push(node);
    byId.set(node.id, node);
    return node;
  };
  const edge = (from: string, to: string, label: string): void => {
    const target = byId.get(to);
    edges.push({ from, to, label, active: target?.state === "running" || target?.state === "blocked" });
  };

  const startedAt = task.startedAt ?? null;
  const endedAt = task.endedAt ?? null;
  const trigger = addNode({
    id: `trigger:${task.id}`,
    kind: "trigger",
    title: triggerTitle(task),
    subtitle: clip(task.title ?? task.kind),
    state,
    conversationId: task.conversationId,
    callId: "",
    startedAt,
    endedAt: ended ? endedAt : null,
    elapsedMs: elapsed(startedAt, ended ? endedAt : null, now),
    steps: 0,
    lastLine: "",
    reads: [],
    writes: [],
  });

  const parentStage =
    input.stages?.find((stage) => stage.parent && stage.conversationId === task.conversationId) ??
    input.stages?.find((stage) => stage.parent);
  const parentFiles = parentStage === undefined ? { reads: [], writes: [] } : extractTouchedFiles(parentStage.steps);
  const rawPhase = typeof task.phase === "string" ? task.phase.trim() : "";
  const phase = rawPhase.length > 0 ? rawPhase : state === "running" ? (latestStepSummary(parentStage?.steps) ?? "思考与执行中") : "等待开始";
  const turn = addNode({
    id: `turn:${task.id}`,
    kind: "turn",
    title: `主会话 #${task.conversationId}`,
    subtitle: ledgerSubtitle(input.ledger, clip(phase)),
    state,
    conversationId: task.conversationId,
    callId: "",
    startedAt,
    endedAt: ended ? endedAt : null,
    elapsedMs: elapsed(startedAt, ended ? endedAt : null, now),
    steps: parentStage?.steps.length ?? 0,
    lastLine: "",
    reads: parentFiles.reads,
    writes: parentFiles.writes,
  });
  edge(trigger.id, turn.id, "任务输入");

  const stageByConv = new Map<number, TaskLogStage>();
  for (const stage of input.stages ?? []) stageByConv.set(stage.conversationId, stage);
  const activities = [...(input.subAgents ?? [])].sort((left, right) => {
    const leftStart = left.startedAt ?? Number.POSITIVE_INFINITY;
    const rightStart = right.startedAt ?? Number.POSITIVE_INFINITY;
    return leftStart === rightStart ? left.conversationId - right.conversationId : leftStart - rightStart;
  });
  let previousStage: FlowNode | undefined;
  for (const activity of activities) {
    const stageLog = stageByConv.get(activity.conversationId);
    const files = stageLog === undefined ? { reads: [], writes: [] } : extractTouchedFiles(stageLog.steps);
    const node = addNode({
      id: `stage:${activity.conversationId}`,
      kind: "stage",
      title: activity.role === null || activity.role.length === 0 ? `阶段 #${activity.conversationId}` : clip(activity.role),
      subtitle: activity.tool === null ? "子阶段" : `最近工具：${activity.tool}`,
      state: stageState(activity),
      conversationId: activity.conversationId,
      callId: "",
      startedAt: activity.startedAt,
      endedAt: activity.endedAt,
      elapsedMs: elapsed(activity.startedAt, activity.endedAt, now),
      steps: activity.steps,
      lastLine: activity.tool ?? "",
      reads: files.reads,
      writes: files.writes,
    });
    const parallel =
      previousStage !== undefined &&
      previousStage.startedAt !== null &&
      node.startedAt !== null &&
      Math.abs(node.startedAt - previousStage.startedAt) < 2000;
    if (parallel) {
      edge(turn.id, node.id, "并行执行");
    } else if (previousStage !== undefined) {
      edge(previousStage.id, node.id, filesLabel(previousStage));
    } else {
      edge(turn.id, node.id, "阶段交接");
    }
    previousStage = node;
  }

  for (const agent of [...(input.agents ?? [])].filter((item) => item.status === "working" || item.status === "failed").sort((a, b) => a.name.localeCompare(b.name))) {
    const detail = [agent.role, agent.current ?? agent.last, agent.status].filter((part) => part !== undefined && part !== null && part.length > 0);
    const node = addNode({
      id: `agent:${agent.name}`,
      kind: "agent",
      title: clip(agent.name),
      subtitle: clip(detail.join(" · ")),
      state: agent.status === "working" ? "running" : "failed",
      conversationId: agent.conversationId,
      callId: "",
      startedAt: null,
      endedAt: null,
      elapsedMs: 0,
      steps: 0,
      lastLine: clip(agent.current ?? agent.last ?? ""),
      reads: [],
      writes: [],
    });
    edge(turn.id, node.id, "委派协作");
  }

  const running = (): FlowNode | undefined => {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const candidate = nodes[index];
      if (candidate !== undefined && candidate.state === "running") return candidate;
    }
    return undefined;
  };

  const activeTools = [...(input.activeTools ?? [])].sort((a, b) => a.startedAt - b.startedAt);
  const consumedActive = new Set<string>();
  const parentToolSteps =
    activities.length === 0 && parentStage !== undefined
      ? parentStage.steps.filter((step) => step.kind === "tool").slice(-6)
      : [];
  let chainTail: FlowNode = turn;
  for (const step of parentToolSteps) {
    const matched = activeTools.find(
      (call) =>
        (step.call !== undefined && step.call.length > 0 && call.callId === step.call) ||
        (step.tool !== undefined && call.tool === step.tool && step.label !== undefined && (call.cwd === step.label || call.lastLine === step.label)),
    );
    if (matched !== undefined) consumedActive.add(matched.callId);
    const runningStep = step.state === "running" || matched !== undefined;
    const stepFiles = extractTouchedFiles([step]);
    const stepId = step.call !== undefined && step.call.length > 0 ? `tool:${step.call}` : `tool:step:${step.id}`;
    if (byId.has(stepId)) continue;
    const detail = firstPath(step.args, step.label) ?? "";
    const node = addNode({
      id: stepId,
      kind: "tool",
      title: clip(step.tool ?? "工具"),
      subtitle: clip(detail),
      state: runningStep ? "running" : step.state === "failed" ? "failed" : "done",
      conversationId: task.conversationId,
      callId: step.call ?? matched?.callId ?? "",
      startedAt: step.at,
      endedAt: runningStep ? null : step.at,
      elapsedMs: runningStep ? (matched?.elapsedMs ?? elapsed(step.at, null, now)) : 0,
      steps: 1,
      lastLine: clip(detail),
      reads: stepFiles.reads,
      writes: stepFiles.writes,
    });
    edge(chainTail.id, node.id, "调用工具");
    chainTail = node;
  }

  let toolParent = running() ?? turn;
  const attachTools = !ended && (state === "running" || nodes.some((node) => node.kind === "stage" && node.state === "running"));
  if (attachTools) {
    for (const call of activeTools) {
      if (consumedActive.has(call.callId)) continue;
      if (byId.has(`tool:${call.callId}`)) continue;
      const toolStarted = call.startedAt ?? null;
      const node = addNode({
        id: `tool:${call.callId}`,
        kind: "tool",
        title: clip(call.tool),
        subtitle: clip(call.cwd),
        state: "running",
        conversationId: task.conversationId,
        callId: call.callId,
        startedAt: toolStarted,
        endedAt: null,
        elapsedMs: call.elapsedMs > 0 ? call.elapsedMs : elapsed(toolStarted, null, now),
        steps: 1,
        lastLine: clip(call.lastLine),
        reads: [],
        writes: [],
      });
      edge(toolParent.id, node.id, "调用工具");
    }
  }

  let gateCount = 0;
  const gateParent = running() ?? toolParent ?? turn;
  for (const approval of input.approvals ?? []) {
    if (approval.conversationId !== undefined && approval.conversationId !== null && approval.conversationId !== task.conversationId) continue;
    const gateStarted = approval.createdAt ?? null;
    const node = addNode({
      id: `gate:approval:${approval.callId}`,
      kind: "gate",
      title: `${clip(approval.tool)} 审批`,
      subtitle: clip(approval.summary || approval.reason || ""),
      state: "blocked",
      conversationId: approval.conversationId ?? task.conversationId,
      callId: approval.callId,
      startedAt: gateStarted,
      endedAt: null,
      elapsedMs: elapsed(gateStarted, null, now),
      steps: 0,
      lastLine: clip(approval.summary || approval.reason || ""),
      reads: [],
      writes: [],
    });
    gateCount += 1;
    edge(gateParent.id, node.id, "等待确认");
  }
  for (const page of input.pendingPages ?? []) {
    if (page.conversationId !== null && page.conversationId !== task.conversationId) continue;
    const node = addNode({
      id: `gate:page:${page.token}`,
      kind: "gate",
      title: clip(page.title),
      subtitle: clip(page.hint),
      state: "blocked",
      conversationId: page.conversationId ?? task.conversationId,
      callId: "",
      startedAt: page.at,
      endedAt: null,
      elapsedMs: elapsed(page.at, null, now),
      steps: 0,
      lastLine: clip(page.hint),
      reads: [],
      writes: [],
    });
    gateCount += 1;
    edge(gateParent.id, node.id, "等待确认");
  }
  if (input.pendingClarify !== undefined && input.pendingClarify !== null) {
    const clarify = input.pendingClarify;
    const node = addNode({
      id: `gate:clarify:${task.conversationId}`,
      kind: "gate",
      title: "等待澄清",
      subtitle: clip(clarify.question),
      state: "blocked",
      conversationId: task.conversationId,
      callId: "",
      startedAt: clarify.at,
      endedAt: null,
      elapsedMs: elapsed(clarify.at, null, now),
      steps: 0,
      lastLine: clip(clarify.question),
      reads: [],
      writes: [],
    });
    gateCount += 1;
    edge(gateParent.id, node.id, "等待确认");
  }
  if (gateCount > 0 && turn.state !== "failed") turn.state = "blocked";

  const touched = new Map<string, TouchedFile>();
  for (const node of nodes) {
    for (const path of node.reads) {
      if (!touched.has(path)) touched.set(path, { path, op: "read", by: node.title });
    }
    for (const path of node.writes) {
      const prior = touched.get(path);
      if (prior === undefined || prior.op === "read") touched.set(path, { path, op: "write", by: node.title });
    }
  }
  const touchedFiles = [...touched.values()].slice(0, MAX_TOUCHED_FILES);

  const totalWrites = [...touched.values()].filter((file) => file.op === "write").length;
  const done = input.doneClaim ?? null;
  if (totalWrites > 0 || done !== null || ended) {
    const outputState: FlowNodeState =
      done !== null ? (done.met ? "done" : "failed") : ended ? (state === "failed" ? "failed" : "done") : "running";
    const pieces: string[] = [];
    if (totalWrites > 0) pieces.push(`改动 ${totalWrites} 个文件`);
    if (done !== null) pieces.push(`${done.met ? "目标达成" : "目标未达成"}：${clip(done.why)}`);
    const output = addNode({
      id: `output:${task.id}`,
      kind: "output",
      title: "产出",
      subtitle: pieces.length > 0 ? pieces.join(" · ") : "任务结束",
      state: outputState,
      conversationId: task.conversationId,
      callId: "",
      startedAt,
      endedAt: ended ? endedAt : null,
      elapsedMs: elapsed(startedAt, ended ? endedAt : null, now),
      steps: 0,
      lastLine: done === null ? "" : clip(done.why),
      reads: [],
      writes: [],
    });
    const source =
      nodes
        .slice()
        .reverse()
        .find((node) => node.kind === "stage" || node.kind === "agent" || node.kind === "tool") ?? turn;
    edge(source.id, output.id, totalWrites > 0 ? `写入 ${totalWrites} 个文件` : "汇总结论");
  }

  for (const item of edges) {
    const target = byId.get(item.to);
    item.active = target?.state === "running" || target?.state === "blocked";
  }
  return {
    taskId: task.id,
    kind: task.kind,
    title: task.title ?? task.kind,
    status: task.status,
    conversationId: task.conversationId,
    updatedAt: now,
    nodes,
    edges,
    touchedFiles,
  };
}

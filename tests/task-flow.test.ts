import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { buildTaskFlow, extractTouchedFiles } from "../src/core/task-flow.ts";
import type { TaskLogStep } from "../src/core/activity.ts";

const step = (id: number, tool: string, path: string): TaskLogStep => ({
  id,
  kind: "tool",
  at: id,
  tool,
  label: path,
  args: JSON.stringify({ path }),
  state: "ok",
});

const parentStep = (id: number, tool: string, path: string, useFile = false): TaskLogStep => ({
  id,
  kind: "tool",
  at: id,
  tool,
  label: useFile ? path : "ignored",
  args: JSON.stringify(useFile ? { file: path } : { path }),
  state: "ok",
});

test("a single turn flow carries its trigger, ledger progress, touched files and output", () => {
  const flow = buildTaskFlow({
    task: {
      id: 9,
      kind: "app.feature",
      title: "做实时运行流",
      status: "running",
      phase: "执行中",
      conversationId: 7,
      surfaceKind: "client",
      startedAt: 1_000,
      endedAt: null,
    },
    ledger: {
      title: "任务",
      items: [
        { text: "写接口", done: true },
        { text: "补单测", done: false },
      ],
    },
    stages: [
      {
        conversationId: 7,
        parent: true,
        role: null,
        more: 0,
        steps: [parentStep(1, "read", "src/a.ts"), parentStep(2, "edit", "src/b.ts"), parentStep(3, "write", "src/c.ts", true)],
      },
    ],
    now: 2_500,
  });

  const trigger = flow.nodes.find((node) => node.kind === "trigger");
  const turn = flow.nodes.find((node) => node.kind === "turn");
  const output = flow.nodes.find((node) => node.kind === "output");
  assert.equal(trigger?.title, "桌面会话");
  assert.equal(trigger?.state, "running");
  assert.equal(turn?.subtitle, "台账 1/2 · 补单测");
  assert.deepEqual(turn?.reads, ["src/a.ts"]);
  assert.deepEqual(turn?.writes, ["src/b.ts", "src/c.ts"]);
  assert.equal(turn?.elapsedMs, 1_500);
  assert.ok(output);
  assert.equal(output?.subtitle, "改动 2 个文件");
  assert.deepEqual(
    flow.edges.map((item) => `${item.from}->${item.to}:${item.label}`),
    [
      "trigger:9->turn:9:任务输入",
      "turn:9->tool:step:1:调用工具",
      "tool:step:1->tool:step:2:调用工具",
      "tool:step:2->tool:step:3:调用工具",
      "tool:step:3->output:9:写入 2 个文件",
    ],
  );
  const tools = flow.nodes.filter((node) => node.kind === "tool");
  assert.deepEqual(
    tools.map((node) => `${node.title}:${node.subtitle}:${node.state}`),
    ["read:src/a.ts:done", "edit:src/b.ts:done", "write:src/c.ts:done"],
  );
  assert.deepEqual(tools[0]?.reads, ["src/a.ts"]);
  assert.deepEqual(tools[2]?.writes, ["src/c.ts"]);
  assert.deepEqual(flow.touchedFiles, [
    { path: "src/a.ts", op: "read", by: "主会话 #7" },
    { path: "src/b.ts", op: "write", by: "主会话 #7" },
    { path: "src/c.ts", op: "write", by: "主会话 #7" },
  ]);
  assert.equal(flow.updatedAt, 2_500);
});

test("sub stages fork in parallel by start time and link serially with file labels", () => {
  const flow = buildTaskFlow({
    task: {
      id: 10,
      kind: "app.feature",
      title: "串行并行",
      status: "running",
      phase: "p",
      conversationId: 7,
      startedAt: 1_000,
    },
    subAgents: [
      { conversationId: 101, role: "设计", steps: 1, tool: "read", live: true, startedAt: 1_000, endedAt: null, state: "live" },
      { conversationId: 102, role: "实现", steps: 1, tool: "edit", live: true, startedAt: 1_500, endedAt: null, state: "live" },
      { conversationId: 103, role: "测试", steps: 0, tool: null, live: false, startedAt: 10_000, endedAt: 12_000, state: "done" },
    ],
    stages: [
      {
        conversationId: 101,
        parent: false,
        role: "设计",
        more: 0,
        steps: [step(1, "read", "docs/plan.md")],
      },
      {
        conversationId: 102,
        parent: false,
        role: "实现",
        more: 0,
        steps: [step(1, "edit", "src/main.ts")],
      },
    ],
    now: 3_000,
  });

  const stageEdges = flow.edges.filter((edge) => edge.to.startsWith("stage:"));
  assert.equal(stageEdges[0]?.from, "turn:10");
  assert.equal(stageEdges[0]?.label, "阶段交接");
  assert.equal(stageEdges[1]?.from, "turn:10");
  assert.equal(stageEdges[1]?.label, "并行执行");
  assert.equal(stageEdges[2]?.from, "stage:102");
  assert.equal(stageEdges[2]?.label, "写入 1");
  assert.equal(flow.nodes.find((node) => node.id === "stage:101")?.state, "running");
  assert.equal(flow.nodes.find((node) => node.id === "stage:103")?.state, "done");
});

test("a tool and blocking gates attach to the deepest running node", () => {
  const flow = buildTaskFlow({
    task: {
      id: 11,
      kind: "pi.generation",
      title: "阻塞",
      status: "running",
      phase: "工具",
      conversationId: 7,
      startedAt: 1_000,
    },
    subAgents: [
      { conversationId: 201, role: "实现", steps: 1, tool: "bash", live: true, startedAt: 1_000, endedAt: null, state: "live" },
    ],
    activeTools: [{ callId: "call-1", tool: "bash", cwd: "/tmp", startedAt: 1_200, elapsedMs: 400, lastLine: "go test" }],
    approvals: [{ callId: "call-2", tool: "bash", summary: "执行测试", reason: "需要确认", conversationId: 7, createdAt: 1_500 }],
    pendingPages: [{ token: "p1", title: "登录", hint: "验证码", kind: "code", conversationId: 7, at: 1_600 }],
    pendingClarify: { question: "选哪个？", options: ["A", "B"], at: 1_700 },
    now: 2_000,
  });

  const tool = flow.nodes.find((node) => node.kind === "tool");
  assert.equal(tool?.id, "tool:call-1");
  assert.equal(tool?.callId, "call-1");
  assert.equal(tool?.elapsedMs, 400);
  assert.equal(tool?.lastLine, "go test");
  assert.equal(flow.edges.find((edge) => edge.to === "tool:call-1")?.from, "stage:201");
  assert.equal(flow.edges.find((edge) => edge.to === "tool:call-1")?.label, "调用工具");
  const gates = flow.nodes.filter((node) => node.kind === "gate");
  assert.equal(gates.length, 3);
  assert.ok(gates.every((gate) => gate.state === "blocked"));
  assert.ok(gates.every((gate) => flow.edges.find((edge) => edge.to === gate.id && edge.label === "等待确认")?.active === true));
  assert.equal(gates.find((gate) => gate.id === "gate:clarify:7")?.subtitle, "选哪个？");
  assert.equal(gates.find((gate) => gate.id === "gate:approval:call-2")?.callId, "call-2");
});

test("terminal and pending tasks ignore process-wide active tools", () => {
  const activeTools = [{ callId: "call-x", tool: "bash", cwd: "/tmp", startedAt: 1_200, elapsedMs: 400, lastLine: "sleep 30" }];
  const terminalFlow = buildTaskFlow({
    task: { id: 14, kind: "pi.generation", title: "结束", status: "terminal", conversationId: 7, startedAt: 1_000, endedAt: 2_000, outcome: { status: "completed" } },
    activeTools,
    now: 3_000,
  });
  assert.equal(terminalFlow.nodes.filter((node) => node.kind === "tool").length, 0);

  const waitingFlow = buildTaskFlow({
    task: { id: 15, kind: "pi.generation", title: "等待", status: "waiting", conversationId: 7, startedAt: 1_000 },
    activeTools,
    now: 2_000,
  });
  assert.equal(waitingFlow.nodes.filter((node) => node.kind === "tool").length, 0);
});

test("gates block a pending turn and keep incident edges active", () => {
  const approval = { callId: "call-gate", tool: "bash", summary: "执行测试", reason: "需要确认", conversationId: 7, createdAt: 1_500 };
  const flow = buildTaskFlow({
    task: { id: 16, kind: "pi.generation", title: "等待确认", status: "waiting", conversationId: 7, startedAt: 1_000 },
    approvals: [approval],
    now: 2_000,
  });
  const turn = flow.nodes.find((node) => node.kind === "turn");
  assert.equal(turn?.state, "blocked");
  assert.equal(flow.edges.find((edge) => edge.to === turn?.id)?.active, true);
  assert.equal(flow.edges.find((edge) => edge.from === turn?.id)?.active, true);

  const failed = buildTaskFlow({
    task: { id: 17, kind: "pi.generation", title: "失败", status: "failed", conversationId: 7, startedAt: 1_000, endedAt: 1_500, outcome: { status: "failed" } },
    approvals: [approval],
    now: 2_000,
  });
  const failedTurn = failed.nodes.find((node) => node.kind === "turn");
  assert.equal(failedTurn?.state, "failed");
  assert.equal(failed.edges.find((edge) => edge.to === failedTurn?.id)?.active, false);
  assert.equal(failed.edges.find((edge) => edge.from === failedTurn?.id && edge.to.startsWith("gate:"))?.active, true);
});

test("done claim and terminal failure produce output states, and files are capped", () => {
  const steps = Array.from({ length: 30 }, (_, index) => step(index + 1, index % 2 === 0 ? "read" : "write", `f${index}.ts`));
  const files = extractTouchedFiles(steps);
  assert.equal(files.reads.length, 15);
  assert.equal(files.writes.length, 15);
  const capped = extractTouchedFiles(Array.from({ length: 30 }, (_, index) => step(index + 1, "read", `r${index}.ts`)));
  assert.equal(capped.reads.length, 20);
  assert.deepEqual(extractTouchedFiles([{ id: 1, kind: "tool", at: 1, tool: "edit", label: "fallback.ts", state: "ok" }]).writes, ["fallback.ts"]);

  const doneFlow = buildTaskFlow({
    task: { id: 12, kind: "app.feature", title: "完成", status: "terminal", conversationId: 7, startedAt: 100, endedAt: 500, outcome: { status: "completed" } },
    subAgents: [],
    agents: [
      { name: "小助手", role: "coder", conversationId: 44, status: "working", current: "写测试", last: "完成 A", updatedAt: 3 },
      { name: "闲置", role: "coder", conversationId: 45, status: "idle", current: null, last: null, updatedAt: 4 },
    ],
    doneClaim: { met: true, why: "全绿", at: 400 },
    now: 1_000,
  });
  assert.equal(doneFlow.nodes.find((node) => node.kind === "agent")?.id, "agent:小助手");
  assert.equal(doneFlow.nodes.find((node) => node.kind === "agent")?.state, "running");
  assert.equal(doneFlow.nodes.filter((node) => node.kind === "agent").length, 1);
  assert.equal(doneFlow.edges.find((edge) => edge.to === "agent:小助手")?.label, "委派协作");
  const output = doneFlow.nodes.find((node) => node.kind === "output");
  assert.equal(output?.state, "done");
  assert.equal(output?.subtitle, "目标达成：全绿");
  assert.equal(output?.elapsedMs, 400);

  const failed = buildTaskFlow({
    task: { id: 13, kind: "pi.generation", status: "terminal", conversationId: 7, outcome: { status: "failed" } },
    doneClaim: { met: false, why: "测试挂了", at: 1 },
  });
  assert.equal(failed.nodes.find((node) => node.kind === "output")?.state, "failed");
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

const port = await freePort();
const token = "{{SECRET_task_flow_test_token}}";
process.env["AGENT_HTTP_PORT"] = String(port);
process.env["AGENT_HTTP_TOKEN"] = token;

const { startAgentServer } = await import("../src/server/index.ts");
const { LedgerDoc } = await import("../src/extensions/ledger.ts");
const { Agents } = await import("../src/extensions/agents.ts");

const record = {
  id: 21,
  kind: "app.feature",
  input: { spec: "做实时运行流" },
  conversationId: 7,
  state: { status: "running", phase: "执行中" },
  startedAt: 1_000,
  endedAt: null,
};
const runtime = {
  harness: {
    getTask: async (id: unknown) => (Number(id) === 21 ? record : undefined),
    inspect: async () => ({
      tasks: [
        { record: { id: 20, conversationId: 7, kind: "pi.generation", state: { status: "terminal", outcome: { status: "completed" } } }, state: { status: "terminal", outcome: { status: "completed" } } },
        { record, state: record.state },
      ],
    }),
    snapshot: async (doc: unknown) => {
      if (doc === LedgerDoc) return { byConversation: { "7": { title: "任务", items: [{ text: "平台", done: true }, { text: "运行流", done: false }], at: 1 } } };
      if (doc === Agents) return { agents: { 小助手: { role: "coder", conversationId: 44, status: "working", current: "写测试", last: null, updatedAt: 3 } } };
      return undefined;
    },
  },
  surfaceOf: async () => "client:7",
};

let server: { port: number; close(): Promise<void> };
before(async () => {
  server = await startAgentServer(runtime as never);
});
after(async () => {
  await server.close();
});

const headers = { authorization: `Bearer ${token}` };

test("GET /api/task/flow validates parameters, finds tasks by id or conversation and returns the graph", async () => {
  const missing = await fetch(`http://127.0.0.1:${port}/api/task/flow`, { headers });
  assert.equal(missing.status, 400);
  const badId = await fetch(`http://127.0.0.1:${port}/api/task/flow?id=abc`, { headers });
  assert.equal(badId.status, 400);
  const badConv = await fetch(`http://127.0.0.1:${port}/api/task/flow?conversationId=abc`, { headers });
  assert.equal(badConv.status, 400);
  const unknown = await fetch(`http://127.0.0.1:${port}/api/task/flow?id=999`, { headers });
  assert.equal(unknown.status, 404);
  const noTask = await fetch(`http://127.0.0.1:${port}/api/task/flow?conversationId=404`, { headers });
  assert.equal(noTask.status, 404);

  const byId = await fetch(`http://127.0.0.1:${port}/api/task/flow?id=21`, { headers });
  assert.equal(byId.status, 200);
  const flow = (await byId.json()) as {
    taskId: number;
    title: string;
    status: string;
    nodes: Array<{ kind: string; subtitle: string }>;
    edges: Array<{ from: string; to: string }>;
  };
  assert.equal(flow.taskId, 21);
  assert.equal(flow.title, "做实时运行流");
  assert.equal(flow.status, "running");
  assert.equal(flow.nodes.find((node) => node.kind === "trigger")?.subtitle, "做实时运行流");
  assert.equal(flow.nodes.find((node) => node.kind === "turn")?.subtitle, "台账 1/2 · 运行流");
  assert.equal(flow.nodes.find((node) => node.kind === "agent")?.subtitle.includes("coder"), true);
  assert.ok(flow.edges.some((edge) => edge.to === "agent:小助手"));

  const byConversation = await fetch(`http://127.0.0.1:${port}/api/task/flow?conversationId=7`, { headers });
  assert.equal(byConversation.status, 200);
  assert.equal(((await byConversation.json()) as { taskId: number }).taskId, 21);
});


test("a running single-agent task without a phase keeps a real latest-step subtitle", () => {
  const withTool = buildTaskFlow({
    task: {
      id: 41,
      kind: "pi.turn",
      title: "补全工具链",
      status: "running",
      phase: null,
      conversationId: 7,
      startedAt: 1_000,
    },
    stages: [
      {
        conversationId: 7,
        parent: true,
        role: null,
        more: 0,
        steps: [step(1, "bash", "go test ./...")],
      },
    ],
    now: 2_000,
  });
  assert.equal(withTool.nodes.find((node) => node.kind === "turn")?.subtitle, "bash · go test ./...");

  const bare = buildTaskFlow({
    task: {
      id: 42,
      kind: "pi.turn",
      title: "思考中",
      status: "running",
      phase: "",
      conversationId: 8,
      startedAt: 1_000,
    },
    now: 2_000,
  });
  assert.equal(bare.nodes.find((node) => node.kind === "turn")?.subtitle, "思考与执行中");
});

test("single-agent parent tool chain marks running calls and deduplicates active tools", () => {
  const many: TaskLogStep[] = [];
  for (let index = 1; index <= 8; index += 1) {
    many.push({
      id: index,
      kind: "tool",
      at: 1_000 + index,
      tool: index === 8 ? "bash" : "read",
      label: index === 8 ? "go test ./..." : `src/f${index}.ts`,
      args: JSON.stringify(index === 8 ? { command: "go test ./..." } : { path: `src/f${index}.ts` }),
      state: index === 8 ? "running" : "ok",
      call: index === 8 ? "call-8" : undefined,
    });
  }
  const flow = buildTaskFlow({
    task: {
      id: 43,
      kind: "pi.turn",
      title: "单 Agent 工具链",
      status: "running",
      phase: "执行中",
      conversationId: 7,
      startedAt: 1_000,
    },
    stages: [{ conversationId: 7, parent: true, role: null, more: 0, steps: many }],
    activeTools: [{ callId: "call-8", tool: "bash", cwd: "/repo", startedAt: 1_008, elapsedMs: 600, lastLine: "go test ./..." }],
    now: 2_000,
  });

  const tools = flow.nodes.filter((node) => node.kind === "tool");
  assert.equal(tools.length, 6);
  assert.equal(tools[0]?.id, "tool:step:3");
  assert.equal(tools[5]?.id, "tool:call-8");
  assert.equal(tools[5]?.state, "running");
  assert.equal(tools[5]?.subtitle, "go test ./...");
  assert.equal(tools[5]?.elapsedMs, 600);
  assert.deepEqual(
    flow.edges.map((item) => `${item.from}->${item.to}`),
    [
      "trigger:43->turn:43",
      "turn:43->tool:step:3",
      "tool:step:3->tool:step:4",
      "tool:step:4->tool:step:5",
      "tool:step:5->tool:step:6",
      "tool:step:6->tool:step:7",
      "tool:step:7->tool:call-8",
    ],
  );
});

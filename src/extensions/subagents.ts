import {
  configure,
  defineExtension,
  defineTask,
  defineTool,
  type ConversationId,
  type Extension,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { settle } from "../core/settle.ts";
import type { TaskRuntime, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { ROLES, toolsFor, type RoleName } from "./roles.ts";
import { notify, surfaceForConversation } from "../core/channel.ts";
import { reportSurface, ChatPolicy, isIsolatedPolicy } from "../core/access.ts";
import type { ExtensionHost } from "../runtime-types.ts";
import { log, logError } from "../log.ts";
import { linkChildSession } from "./tracing.ts";
import { AGENT_TASKS, AGENT_TOOLS, setAgentBoundary } from "./agents.ts";
import { config } from "../config.ts";
import { renderGate, type GateStage } from "../runtime/gate.ts";
import { idNumber, toConversationId, toTaskId } from "../ids.ts";
import {
  buildStagePrompt,
  buildSummary,
  cutAtLine,
  decisionsFrom,
  executeChildStage,
  featureStages,
  runFeaturePipeline,
  type FeaturePipelineHost,
  type FeaturePipelineResult,
  type FeatureStage,
  type FeatureStageResult,
  type StageChild,
  type StageOps,
  type SubagentResult,
} from "./subagents-pipeline.ts";

export {
  buildStagePrompt,
  buildSummary,
  cutAtLine,
  decisionsFrom,
  runFeaturePipeline,
  type FeaturePipelineHost,
  type FeaturePipelineResult,
  type FeatureStageResult,
};

const ROLE_NAMES = Object.keys(ROLES) as RoleName[];

function asJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(asJsonValue);
  if (typeof value !== "object") return null;
  const out: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = asJsonValue(item);
  return out;
}
const CHILD_MAP = "subagents:children";

function isRole(value: unknown): value is RoleName {
  return typeof value === "string" && (ROLE_NAMES as string[]).includes(value);
}

/**
 * Every child is a task-owned conversation with the role's instructions and tools.
 * A child never gets the delegate tools again: one level of fan-out, bounded cost.
 */
async function configureChild(
  tx: Tx,
  id: ConversationId,
  role: RoleName,
  isolated: boolean,
  boundary: Extension | undefined,
): Promise<void> {
  await configure(tx, id, {
    extensions: { remove: boundary === undefined ? [] : [boundary] },
    instructions: `${ROLES[role].instructions}\n\n角色上限：${ROLES[role].maxTurns} 轮工具调用。`,
    ...toolsFor(role),
    maxTurns: ROLES[role].maxTurns,
    // A child is asked to act, not to deliberate: its level comes from the role, not from the
    // conversation that hired it, which would otherwise lend it the owner's `high`.
    thinkingLevel: ROLES[role].thinkingLevel,
  });
  // A child of an isolated conversation stays isolated. The memory extension reads this flag off
  // the child's own id, so without it a child hired inside a shared group would see the owner's
  // global memory — the isolation that hid it from the group would stop at the subagent boundary.
  if (isolated) {
    const doc = await tx.doc(ChatPolicy, toConversationId(id));
    doc.isolated = true;
  }
}

/**
 * Where a stage actually writes. A task-owned child is configured without its own cwd, so the
 * environment falls back to the workspace; ask the harness only to catch a child that was given one.
 */
async function stageCwdOf(
  host: Pick<ExtensionHost, "getHarness">,
  id: ConversationId,
  context: Context,
): Promise<string> {
  const harness = host.getHarness();
  if (harness !== undefined) {
    const full = await harness.conversation(id, context).catch(() => undefined);
    const agent = full === undefined ? undefined : await full.agent(context).catch(() => undefined);
    if (agent?.cwd !== undefined && agent.cwd.length > 0) return agent.cwd;
  }
  return config.workspace;
}

export async function ensureChild(
  api: ToolExecutionApi,
  context: Context,
  key: string,
  role: RoleName,
  boundary?: Extension,
): Promise<ConversationId> {
  // One memo key per child: parallel delegate_parallel calls used to read-modify-write the same
  // map and overwrite each other's entries, losing children on replay.
  const known = await api.memo<number>(`${CHILD_MAP}:${key}`, context);
  if (known !== undefined) return toConversationId(known);

  const parentPolicy = await api
    .snapshot(ChatPolicy, api.conversationId, context)
    .catch(() => undefined);
  const isolated = isIsolatedPolicy(parentPolicy);

  const created = await api.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
    await configureChild(tx, conversation.id, role, isolated, boundary);
    return idNumber(conversation.id);
  }, context);

  // First write wins: a retry after a crash keeps the child that already exists.
  await api.memo(`${CHILD_MAP}:${key}`, created, context);
  // So the child's spans can be traced back to the conversation that asked for it.
  linkChildSession(created, idNumber(api.conversationId));
  log("subagent", `spawned ${role}`, { key, conversationId: created });
  return toConversationId(created);
}

export function createSubagentExtension(host: Pick<ExtensionHost, "getHarness">) {
  let selfExtension: Extension | undefined;

  async function runChild(
    api: ToolExecutionApi,
    context: Context,
    key: string,
    role: RoleName,
    task: string,
    /** Set only by the pipeline: a plain delegate has no artefact to check. */
    gate?: GateStage,
    /** Files the design froze; also stored on the child so the tool guard refuses writes. */
    frozen: string[] = [],
  ): Promise<SubagentResult> {
    const ops: StageOps = {
      context,
      logTag: "subagent",
      ensureChild: async (childKey, childRole) =>
        idNumber(await ensureChild(api, context, childKey, childRole, selfExtension)),
      child: async (id) => (await api.conversation(toConversationId(id), context)) as unknown as StageChild | undefined,
      stageCwd: (id) => stageCwdOf(host, toConversationId(id), context),
      memo: (name) => api.memo(name, context),
      remember: async (name, value) => {
        await api.memo(name, asJsonValue(value), context);
      },
      commit: async (fn) => {
        await api.commit(async (tx) => {
          await fn(tx);
        }, context);
      },
      requestId: (childKey, suffix = "") => `subagent:${api.taskId}:${childKey}${suffix}`,
      output: (text) => api.output(text),
    };
    return executeChildStage(ops, { key, role, task, gate, frozenPaths: frozen });
  }

  const delegate = defineTool({
  name: "delegate",
  description:
    "派活给一个专职子 agent：planner（拆需求）/ designer（写设计文档）/ implementer（实现）/ tester（写测试）/ reviewer（只读评审）。子 agent 有自己的会话和上下文，返回它的结论。适合把一件明确的事整体外包。",
  parameters: obj({
    role: str({ description: ROLE_NAMES.join(" | ") }),
    task: str({ description: "给这个角色的完整指令：目标、已知信息、期望产出" }),
  }),
  // Rerunning after a crash must find the same child conversation, not spawn another.
  replay: "safe",
  execute: async (args, api, context) => {
    if (!isRole(args.role)) {
      return { output: [{ type: "text" as const, text: `未知角色 ${args.role}，可选：${ROLE_NAMES.join(", ")}` }] };
    }
    api.output(`派给 ${args.role}（${ROLES[args.role].title}）…`);
    const result = await runChild(api, context, "delegate", args.role, args.task);
    if (!result.ok) {
      // 失败了也把孩子的会话号交出去：没答出来的那一轮，正是要进去看的那一轮。
      const details: Record<string, string | number | boolean> = { role: args.role, failed: true };
      if (result.conversationId !== undefined) details.conversationId = result.conversationId;
      return { output: [{ type: "text" as const, text: `失败：${result.error}` }], isError: true, details };
    }
    await api.details({ conversationId: result.conversationId, role: args.role }, context);
    return {
      output: [{ type: "text" as const, text: `【${args.role} 的产出】\n${result.text}` }],
      details: { conversationId: result.conversationId, role: args.role },
    };
  },
});

const delegateParallel = defineTool({
  name: "delegate_parallel",
  description:
    "并行派给多个角色，全部完成后汇总。适合互不依赖的事（例如同时做 reviewer 评审 + tester 写测试）。",
  parameters: obj({
    tasks: str({
      description: 'JSON 数组：[{"role":"designer","task":"…"},{"role":"reviewer","task":"…"}]。按字符串传入。',
    }),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    let tasks: Array<{ role?: string; task?: string }>;
    try {
      tasks = JSON.parse(args.tasks) as Array<{ role?: string; task?: string }>;
    } catch {
      return { output: [{ type: "text" as const, text: "tasks 必须是 JSON 数组字符串" }], isError: true };
    }
    const jobs = tasks
      .filter((item) => isRole(item.role) && typeof item.task === "string")
      .map((item, index) => ({ role: item.role as RoleName, task: item.task as string, key: `parallel-${index}` }));
    if (jobs.length === 0) {
      return { output: [{ type: "text" as const, text: "没有有效的任务" }], isError: true };
    }
    api.output(`并行派发给 ${jobs.map((job) => job.role).join(" / ")}…`);
    const results = await Promise.all(jobs.map((job) => runChild(api, context, job.key, job.role, job.task)));
    const text = results
      .map((result, index) => {
        const job = jobs[index]!;
        return result.ok ? `【${job.role}】\n${result.text}` : `【${job.role}】失败：${result.error}`;
      })
      .join("\n\n---\n\n");
    const failed = results.filter((result) => !result.ok).length;
    return {
      output: [{ type: "text" as const, text }],
      isError: failed === results.length ? true : undefined,
      details: {
        roles: jobs.map((job) => job.role),
        failed,
        // 并行批次以前只报角色和失败数，父会话因此进不去任何一个孩子。
        children: results.map((result, index) => ({
          role: jobs[index]!.role,
          conversationId: result.conversationId,
          failed: !result.ok,
        })),
      } as never,
    };
  },
});

// ---- background pipeline ---------------------------------------------------

type FeatureInput = {
  spec: string;
  /** Where to report when it finishes. */
  surfaceId: string;
  /** Parent conversation, so the result also lands in its transcript. */
  parentConversationId: number;
  skipTests: boolean;
  skipReview: boolean;
};

const FeatureTask = defineTask<FeatureInput, { phase: "run" }, string>({
  name: "app.feature",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      // Review last, after the tests exist: a reviewer that cannot see the test a change had to pass
      // reviews half the change. It reads the diff, not the summary.
      const stages = featureStages(task.input.skipTests, task.input.skipReview);
      const result = await runFeaturePipeline({
        context,
        logTag: "feature",
        spec: task.input.spec,
        stages,
        ensureChild: async (key, role) => {
          const existing = (await runtime.memo(`child:${key}`, context)) as number | undefined;
          if (existing !== undefined) return existing;
          const parentPolicy = await runtime
            .snapshot(ChatPolicy, toConversationId(task.input.parentConversationId), context)
            .catch(() => undefined);
          let created = 0;
          await runtime.commit(async (tx) => {
            const conversation = await tx.createConversation({
              ownership: { kind: "task", taskId: toTaskId(task.id) },
            });
            await configureChild(tx, conversation.id, role, isIsolatedPolicy(parentPolicy), selfExtension);
            created = idNumber(conversation.id);
            return undefined;
          }, context);
          await runtime.memo(`child:${key}`, created, context);
          log("feature", `spawned ${role}`, { key, conversationId: created });
          return created;
        },
        child: async (id) => (await runtime.conversation(toConversationId(id), context)) as unknown as StageChild | undefined,
        stageCwd: (id) => stageCwdOf(host, toConversationId(id), context),
        memo: (name) => runtime.memo(name, context),
        remember: async (name, value) => {
          await runtime.memo(name, asJsonValue(value), context);
        },
        commit: async (fn) => {
          await runtime.commit(async (tx) => {
            await fn(tx);
            return undefined;
          }, context);
        },
        requestId: (key, suffix = "") => `feature:${String(task.id)}:${key}${suffix}`,
        output: () => {},
      });
      if (result.failedAt !== undefined) {
        const failedStage = stages.find((stage) => stage.key === result.failedAt);
        const role = failedStage?.role ?? "agent";
        await report(runtime, task, context, `❌ ${role} 失败了：${result.failedError ?? ""}`);
        await settle("app.feature", () =>
          runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "failed", error: { message: result.failedError ?? "" } },
            }),
            context,
          ),
        );
        return;
      }
      const summary = buildSummary(task.input.spec, result.outputs, stages, result.gates);
      await report(runtime, task, context, summary);
      await settle("app.feature", () =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: summary } }),
          context,
        ),
      );
    },
  },
  abort: (_task, runtime, context) =>
    settle("app.feature", () =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    ),
});

async function report(
  runtime: TaskRuntime<FeatureInput, { phase: "run" }, string, object>,
  task: { input: FeatureInput },
  context: Context,
  text: string,
): Promise<void> {
  // Land it in the parent transcript so the conversation remembers what happened,
  // then push one message: the owner should not have to poll.
  await runtime.commit(async (tx) => {
    await tx.appendEntry(toConversationId(task.input.parentConversationId), {
      kind: "app.feature-report",
      data: { text: cutAtLine(text, 4000) },
    });
    return undefined;
  }, context);
  const origin = surfaceForConversation(task.input.parentConversationId) ?? task.input.surfaceId;
  // A group asked for the work; the report goes to the owner's DM all the same.
  const surfaceId = await reportSurface(runtime, context, origin);
  const headline = text.startsWith("❌") ? "🧩 需求没做完" : "🧩 需求做完了";
  if (surfaceId.length > 0) {
    await notify(surfaceId, `${headline}\n\n${cutAtLine(text, 3000)}`).catch((error) =>
      logError("feature", "could not notify", error),
    );
  }
}

const buildFeature = defineTool({
  name: "build_feature",
  description:
    "把需求跑完整流水线：designer 写设计文档 → implementer 实现自测 → tester 写测试 → reviewer 评审改动。每个阶段结束都有脚本核验（设计文档真的落盘、代码真的有改动、测试文件真的有改动、评审提问题必须带 文件:行），核验不过先给该阶段一次补充机会，仍不过就把任务判失败并在报告里写清哪项没过。background=\"1\" 时丢到后台跑，立即返回，完成后主动发消息（推荐，尤其是要几分钟的活）；否则同步等待结果。",
  parameters: obj({
    spec: str({ description: "需求描述：要做什么、边界、验收标准" }),
    background: opt(str({ description: '传 "1" 后台跑（推荐）' })),
    skipTests: opt(str({ description: '传 "1" 跳过测试阶段' })),
    skipReview: opt(str({ description: '传 "1" 跳过评审阶段' })),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    if (args.background === "1") {
      const existing = await api.memo<number>("feature-task", context);
      if (existing !== undefined) {
        return {
          output: [{ type: "text" as const, text: `这个后台任务已经派过了（task ${existing}），完成会通知你。` }],
        };
      }
      const surfaceId = surfaceForConversation(api.conversationId) ?? "";
      const taskId = await api.createTask(
        FeatureTask,
        {
          spec: args.spec,
          surfaceId,
          parentConversationId: idNumber(api.conversationId),
          skipTests: args.skipTests === "1",
          skipReview: args.skipReview === "1",
        },
        // Background: outlives this turn, so the conversation goes idle while it runs.
        { ownership: { kind: "conversation" }, background: true },
        context,
      );
      await api.memo("feature-task", idNumber(taskId), context);
      log("feature", "background task created", { taskId, surfaceId });
      return {
        output: [
          {
            type: "text" as const,
            text: `已在后台开工（task ${taskId}）：designer → implementer${
              args.skipTests === "1" ? "" : " → tester"
            }${args.skipReview === "1" ? "" : " → reviewer"}。做完我主动发你消息，期间你可以继续聊别的。`,
          },
        ],
      };
    }

    const result = await runFeaturePipeline({
      context,
      logTag: "subagent",
      spec: args.spec,
      stages: featureStages(args.skipTests === "1", args.skipReview === "1"),
      continueOnFailure: (key) => key === "feature-test" || key === "feature-review",
      ensureChild: async (key, role) => idNumber(await ensureChild(api, context, key, role, selfExtension)),
      child: async (id) => (await api.conversation(toConversationId(id), context)) as unknown as StageChild | undefined,
      stageCwd: (id) => stageCwdOf(host, toConversationId(id), context),
      memo: (name) => api.memo(name, context),
      remember: async (name, value) => {
        await api.memo(name, asJsonValue(value), context);
      },
      commit: async (fn) => {
        await api.commit(async (tx) => {
          await fn(tx);
        }, context);
      },
      requestId: (key, suffix = "") => `subagent:${api.taskId}:${key}${suffix}`,
      output: (text) => api.output(text),
      stageStart: (stage) => api.output(`${stage.step} ${stage.role} ${stage.title}…`),
    });
    const report: string[] = [];
    for (const entry of result.results) {
      const { stage } = entry;
      if (entry.ok) {
        const text = entry.text ?? "";
        report.push(`【${stage.role}】\n${text}${entry.gate === undefined ? "" : `\n\n${renderGate(entry.gate)}`}`);
        continue;
      }
      const failed = `【${stage.role}】失败：${entry.error ?? ""}`;
      if (result.failedAt === stage.key && (stage.key === "feature-design" || stage.key === "feature-implement")) {
        const prefix = report.length === 0 ? "" : `${report.join("\n\n")}\n\n`;
        return {
          output: [
            {
              type: "text" as const,
              text: `${prefix}${stage.key === "feature-design" ? "设计阶段" : "实现阶段"}失败：${entry.error ?? ""}`,
            },
          ],
          isError: true,
        };
      }
      report.push(failed);
    }
    return {
      output: [{ type: "text" as const, text: report.join("\n\n---\n\n") }],
      details: { stages: report.length },
    };
  },
});


const taskStatus = defineTool({
  name: "task_status",
  description:
    "看后台任务状态：不传 taskId 列出当前所有在跑的后台任务（含 app.feature 流水线）；传 taskId 看单个详情。",
  parameters: obj({ taskId: opt(str({ description: "任务 id，可选" })) }),
  replay: "safe",
  execute: async (args, _api, context) => {
    const harness = host.getHarness();
    if (harness === undefined) {
      return { output: [{ type: "text" as const, text: "拿不到 harness 句柄" }], isError: true };
    }
    if (typeof args.taskId === "string" && args.taskId.length > 0) {
      const record = await harness.getTask(toTaskId(args.taskId), context);
      if (record === undefined) {
        return { output: [{ type: "text" as const, text: `没有 task ${args.taskId}（可能已经结束并被清理）` }] };
      }
      const state = record.state as unknown as { status?: string; kind?: string; outcome?: unknown };
      return {
        output: [
          {
            type: "text" as const,
            text: `task ${record.id}
kind: ${record.kind}
status: ${state.status ?? state.kind}
outcome: ${JSON.stringify(
              state.outcome ?? null,
            ).slice(0, 500)}`,
          },
        ],
      };
    }

    const inspection = await harness.inspect(context);
    const live = inspection.tasks.filter((task) => task.record.kind !== "pi.generation");
    if (live.length === 0) {
      return { output: [{ type: "text" as const, text: "现在没有在跑的后台任务" }] };
    }
    const lines = live.map((task) => {
      const state = task.state as unknown as { kind?: string } & Record<string, unknown>;
      const detail = state.kind === "running" ? "running" : state.kind ?? "?";
      return `- ${task.record.id} ${task.record.kind} [${detail}] conversation=${task.record.conversationId}`;
    });
    return { output: [{ type: "text" as const, text: `在跑的任务：\n${lines.join("\n")}` }] };
  },
});

const cancelTask = defineTool({
  name: "cancel_task",
  description: "取消一个后台任务（例如跑偏的 app.feature 流水线）。会级联停掉它拥有的子 agent。",
  parameters: obj({ taskId: str({ description: "要取消的 task id" }) }),
  execute: async (args, _api, context) => {
    const harness = host.getHarness();
    if (harness === undefined) {
      return { output: [{ type: "text" as const, text: "拿不到 harness 句柄" }], isError: true };
    }
    const result = await harness.abortTask(toTaskId(args.taskId), context);
    log("subagent", "cancel requested", { taskId: args.taskId, result });
    return {
      output: [
        {
          type: "text" as const,
          text: result === "terminal" ? `task ${args.taskId} 已经是结束状态` : `已取消 task ${args.taskId}（连带子 agent）`,
        },
      ],
    };
  },
});

  const subagentTools = [delegate, delegateParallel, buildFeature, taskStatus, cancelTask];

  selfExtension = defineExtension({
    name: "subagents",
    // Long-lived named agents live in the same extension: they are the other way to hand work
    // over, and an agent that could hire agents would be an unbounded fan-out.
    tools: [...subagentTools, ...AGENT_TOOLS],
    tasks: [FeatureTask, ...AGENT_TASKS],
  });

  setAgentBoundary(selfExtension);
  return selfExtension;
}

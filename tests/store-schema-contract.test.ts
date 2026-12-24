import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  Harness,
  SystemEntry,
  ToolResultEntry,
  createRegistry,
  defineExtension,
  defineTask,
  type ConversationId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { subAgentActivity } from "../src/core/activity.ts";
import { lastStops } from "../src/core/turn-status.ts";

const ProbeTask = defineTask({
  name: "contract.probe",
  version: 1,
  initial: () => ({ phase: "work" as const }),
  phases: {
    work: async (task, runtime, context) => {
      const input = task.input as { mode: "complete" | "fail" | "sleep" };
      if (input.mode === "complete") {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
        return;
      }
      if (input.mode === "fail") {
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "failed", error: { message: "probe failed", detail: { reason: "probe" } } },
          }),
          context,
        );
        return;
      }
      await runtime.commit(
        () => ({ status: "sleeping", until: 9_999_999_999_999, checkpoint: { phase: "work" } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", reason: "probe aborted" } }),
      context,
    );
  },
});

const context = BACKGROUND_CONTEXT;

function assistantModel(stopReason: string): unknown {
  return [
    {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason,
      timestamp: 1,
    },
  ];
}

test("raw SQLite activity/turn-status reads match the real pi-durable schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-schema-"));
  const dbPath = join(dir, "store.sqlite");
  const registry = createRegistry();
  registry.install(defineExtension({ name: "contract-probe", tasks: [ProbeTask] }));
  const harness = await Harness.open(
    await openNodeSqliteStorage(dbPath),
    { models: createModels(), registry },
    context,
  );
  try {
    const root = await harness.root(context);
    const created = await root.commit(async (tx) => {
      const ids: TaskId[] = [];
      const conversationIds: ConversationId[] = [];
      for (const mode of ["complete", "fail", "sleep"] as const) {
        const taskId = await tx.createTask(ProbeTask, { mode }, { ownership: { kind: "conversation" } });
        ids.push(taskId);
        const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
        conversationIds.push(child.id);
        const childWork = await tx.createTask(ProbeTask, { mode }, {
          ownership: { kind: "conversation" },
          conversationId: child.id,
        });
        ids.push(childWork);
        await tx.appendEntry(SystemEntry, child.id, {
          model: [
            {
              role: "system",
              content: "",
              sections: { instructions: `你的角色：${mode}阶段` },
              timestamp: 1,
            },
          ] as never,
        });
        await tx.appendEntry(ToolResultEntry, child.id, {
          model: [{ role: "toolResult", toolName: "contract_tool", timestamp: 1 }] as never,
          data: { diagnostics: [] },
        });
      }
      await tx.appendEntry(AssistantEntry, root.id, {
        model: assistantModel("error") as never,
      });
      return { ids, conversationIds };
    }, context);
    const childTasks = created.ids;

    await harness.waitForTask(childTasks[0]!, context);
    await harness.waitForTask(childTasks[1]!, context);
    await harness.waitForTask(childTasks[2]!, context);
    await harness.waitForTask(childTasks[3]!, context);

    // The sleep task is live until aborted through the public API.
    for (let i = 0; i < 100; i += 1) {
      const first = await harness.getTask(childTasks[4]!, context);
      const second = await harness.getTask(childTasks[5]!, context);
      if (first?.state.status === "sleeping" && second?.state.status === "sleeping") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await harness.abortTask(childTasks[4]!, context);
    await harness.abortTask(childTasks[5]!, context);
    await harness.waitForTask(childTasks[4]!, context);
    await harness.waitForTask(childTasks[5]!, context);

    const activity = subAgentActivity(dbPath, childTasks[0]!);
    assert.equal(activity.length, 1, "child conversation query must find the task-owned chat");
    const stage = activity[0]!;
    assert.equal(stage.role, "complete阶段", "system instructions JSON path must yield the role");
    assert.equal(stage.tool, "contract_tool", "toolName JSON path must yield the last tool");
    assert.equal(stage.steps, 2);
    assert.equal(stage.state, "done");
    assert.equal(typeof stage.startedAt, "number");
    assert.equal(typeof stage.endedAt, "number");

    const failed = subAgentActivity(dbPath, childTasks[2]!);
    assert.equal(failed[0]?.state, "failed", "failed outcome must be visible through state.outcome.status");

    const aborted = subAgentActivity(dbPath, childTasks[4]!);
    assert.equal(aborted[0]?.state, "failed", "aborted outcome must be treated as a stage failure");

    const abortedConversationId = created.conversationIds[0]!;
    await root.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, abortedConversationId, {
        model: assistantModel("aborted") as never,
      });
    }, context);
    const stops = lastStops(dbPath, [root.id, abortedConversationId]);
    assert.equal(stops.get(root.id), "error");
    assert.equal(stops.get(abortedConversationId), "aborted");
  } finally {
    await harness.close(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

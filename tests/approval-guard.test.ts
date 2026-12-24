import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { guardExtension } from "../src/extensions/approval.ts";
import { dropAllApprovals, registerApproval, pendingCount } from "../src/core/approvals.ts";
import { setApprovalDecider } from "../src/core/channel.ts";
import type { ApprovalDecision } from "../src/core/channel.ts";
import { readRulesSync } from "../src/extensions/rules.ts";

type BeforeTool = (
  call: { id: string; name: string; arguments?: Record<string, unknown> },
  api: {
    conversationId: number;
    taskId: number;
    snapshot: () => Promise<unknown>;
    memo: (...args: unknown[]) => Promise<undefined>;
  },
  context: object,
) => Promise<{ block?: string } | undefined>;

function beforeTool(): BeforeTool {
  const entry = guardExtension.hooks?.find((candidate) => candidate.task === "pi.tool");
  assert.ok(entry !== undefined, "the guard hooks the tool task");
  const handler = (entry.handlers as { beforeTool?: BeforeTool }).beforeTool;
  assert.ok(handler !== undefined, "and it has a beforeTool hook");
  return handler;
}

function fakeApi(memoWrites: unknown[]) {
  return {
    conversationId: 901,
    taskId: 902,
    snapshot: async () => undefined,
    memo: async (...args: unknown[]): Promise<undefined> => {
      // Two args is the read `memo(key, context)`; three is the write `memo(key, value, context)`.
      if (args.length >= 3) memoWrites.push(args[1]);
      return undefined;
    },
  };
}

async function waitPending(): Promise<void> {
  for (let i = 0; i < 100 && pendingCount() === 0; i += 1) {
    await new Promise((done) => setImmediate(done));
  }
  assert.equal(pendingCount(), 1, "the dangerous call should be waiting for approval");
}

function useRegistryDecider(): void {
  setApprovalDecider(async (request) =>
    new Promise<ApprovalDecision>((resolve) => {
      registerApproval({ ...request, resolve });
    }),
  );
}

test("a timed-out approval neither memoizes a denial nor records a refusal", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  useRegistryDecider();
  const rulesBefore = readRulesSync().length;
  const writes: unknown[] = [];
  try {
    const running = beforeTool()(
      { id: "guard-timeout", name: "bash", arguments: { command: "rm -rf /etc/nginx" } },
      fakeApi(writes),
      {},
    );
    await waitPending();
    mock.timers.tick(600_001);
    const result = await running;
    assert.match(result?.block ?? "", /等待确认超时/);
    assert.deepEqual(writes, [], "a timeout must ask again next time, not pin the call as denied");
    assert.equal(readRulesSync().length, rulesBefore, "a timeout is not the owner refusing this class");
  } finally {
    mock.timers.reset();
    dropAllApprovals();
    setApprovalDecider(undefined);
  }
});

test("a shutdown approval neither memoizes a denial nor records a refusal", async () => {
  useRegistryDecider();
  const rulesBefore = readRulesSync().length;
  const writes: unknown[] = [];
  dropAllApprovals();
  const running = beforeTool()(
    { id: "guard-shutdown", name: "bash", arguments: { command: "rm -rf /etc/nginx" } },
    fakeApi(writes),
    {},
  );
  await waitPending();
  dropAllApprovals();
  const result = await running;
  assert.match(result?.block ?? "", /服务关闭/);
  assert.deepEqual(writes, [], "a shutdown must not turn into a lasting denial");
  assert.equal(readRulesSync().length, rulesBefore, "a shutdown is not the owner refusing this class");
  setApprovalDecider(undefined);
});

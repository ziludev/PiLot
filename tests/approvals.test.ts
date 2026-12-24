import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  dropAllApprovals,
  pendingCount,
  registerApproval,
  resolveApproval,
  setWaitRecorder,
} from "../src/core/approvals.ts";
import type { ApprovalDecision } from "../src/core/channel.ts";

/**
 * The approval registry is the fail-closed gate in front of dangerous tool calls. Two
 * incidents lived here: a second click reporting "already handled" after a slow card
 * callback, and a wait that belonged to no turn.
 */
async function register(callId: string, approved: (value: unknown) => void, conversationId?: number): Promise<void> {
  registerApproval({
    callId,
    conversationId,
    tool: "bash",
    reason: "删除文件",
    surfaceId: "oc_test",
    summary: "rm -rf /tmp/x",
    resolve: approved,
  });
}

beforeEach(() => {
  dropAllApprovals();
  setWaitRecorder(undefined);
});

test("a decision reaches the waiting call exactly once", async () => {
  const seen: unknown[] = [];
  await register("call-1", (approved) => seen.push(approved));
  assert.equal(pendingCount(), 1);
  assert.equal(resolveApproval("call-1", true, "test"), true);
  assert.deepEqual(seen, [{ kind: "approved", by: "test" }]);
  assert.equal(pendingCount(), 0);
});

test("the second click is a no-op instead of a second resolve", async () => {
  const seen: unknown[] = [];
  await register("call-2", (approved) => seen.push(approved));
  assert.equal(resolveApproval("call-2", false, "test"), true);
  assert.equal(resolveApproval("call-2", true, "test"), false);
  assert.deepEqual(seen, [{ kind: "denied", by: "test" }]);
});

test("resolving an unknown call reports nothing was waiting", () => {
  assert.equal(resolveApproval("missing", true, "test"), false);
});

test("the wait is recorded with its conversation and duration", async () => {
  const waits: Array<{ conversationId?: number; tool: string; start: number; end: number }> = [];
  setWaitRecorder((wait) => waits.push(wait));
  await register("call-3", () => {}, 42);
  resolveApproval("call-3", true, "test");
  assert.equal(waits.length, 1);
  assert.equal(waits[0]?.conversationId, 42);
  assert.equal(waits[0]?.tool, "bash");
  assert.ok((waits[0]?.end ?? 0) >= (waits[0]?.start ?? 0));
});

test("dropping every pending call records no wait", async () => {
  const waits: unknown[] = [];
  setWaitRecorder((wait) => waits.push(wait));
  await register("call-4", () => {}, 7);
  assert.equal(dropAllApprovals(), 1);
  assert.equal(pendingCount(), 0);
  assert.equal(waits.length, 0);
});

/**
 * The registry owns the pending state now. The Feishu surface used to keep its own map and its own
 * timer next to this one, so "still pending" could be true here and false there — and a timeout that
 * the card reported had nothing to do with what the waiting call was told.
 */
test("a timeout denies through the same path, and the surface hears it once", async () => {
  const settled: ApprovalDecision[] = [];
  const seen: unknown[] = [];
  registerApproval({
    callId: "call-5",
    tool: "bash",
    reason: "删除文件",
    surfaceId: "oc_test",
    summary: "rm -rf /tmp/x",
    timeoutMs: 20,
    onSettled: (outcome) => settled.push(outcome),
    resolve: (approved) => seen.push(approved),
  });
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(settled, [{ kind: "timeout" }]);
  assert.deepEqual(seen, [{ kind: "timeout" }]);
  assert.equal(pendingCount(), 0);
});

test("a request answered before its timeout leaves no timer behind", async () => {
  const settled: unknown[] = [];
  registerApproval({
    callId: "call-6",
    tool: "bash",
    reason: "删除文件",
    surfaceId: "oc_test",
    summary: "rm -rf /tmp/x",
    timeoutMs: 20,
    onSettled: (outcome) => settled.push(outcome),
    resolve: () => {},
  });
  assert.equal(resolveApproval("call-6", true, "client"), true);
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(settled, [{ kind: "approved", by: "client" }]);
  assert.equal(pendingCount(), 0);
});

test("shutdown unblocks every waiter and tells each surface once", async () => {
  const settled: ApprovalDecision[] = [];
  const seen: ApprovalDecision[] = [];
  registerApproval({
    callId: "call-7",
    tool: "bash",
    reason: "删除文件",
    surfaceId: "oc_test",
    summary: "rm -rf /tmp/x",
    onSettled: (outcome) => settled.push(outcome),
    resolve: (approved) => seen.push(approved),
  });
  assert.equal(dropAllApprovals(), 1);
  assert.deepEqual(seen, [{ kind: "shutdown" }]);
  assert.deepEqual(settled, [{ kind: "shutdown" }]);
  assert.equal(pendingCount(), 0);
});

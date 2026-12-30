import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, listApprovals, resolveApproval } from "../src/core/approvals.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { createApprovalRequester } from "../src/channels/approvals.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import type { ApprovalRequest } from "../src/core/channel.ts";

const context = {} as Context;

function fakeHarness() {
  const store = new Map<string, Record<string, unknown>>();
  type Doc = { definition: { kind: string; initial: () => unknown } };
  const harness = {
    snapshot: async (doc: Doc) => structuredClone(store.get(doc.definition.kind) ?? doc.definition.initial()),
    commit: async (body: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map<string, Record<string, unknown>>();
      const open = (doc: Doc) => {
        if (!pending.has(doc.definition.kind)) {
          pending.set(doc.definition.kind, structuredClone(store.get(doc.definition.kind) ?? doc.definition.initial()) as Record<string, unknown>);
        }
        return pending.get(doc.definition.kind) as Record<string, unknown>;
      };
      const result = await body({ doc: async (doc: never) => open(doc) });
      for (const [kind, doc] of pending) store.set(kind, doc);
      return result;
    },
  };
  // @ts-expect-error test double implements only the harness methods approvals touch
  return harness as Harness;
}

const request: ApprovalRequest = {
  callId: "call-approval-1",
  conversationId: 7,
  tool: "bash",
  summary: "ls",
  reason: "check",
  surfaceId: "webhook:alerts:s1",
  timeoutMs: 1000,
};

async function waitForPending(callId: string): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!listApprovals().some((entry) => entry.callId === callId)) {
    if (Date.now() > deadline) throw new Error("timed out waiting for approval registration");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  resetTurnQueues();
  dropAllApprovals();
});

afterEach(() => {
  resetTurnQueues();
  dropAllApprovals();
});

test("createApprovalRequester uses sendPrompt and onSettledPrompt hooks", async () => {
  const harness = fakeHarness();
  await rememberChannelOwnerSurface(harness, context, "webhook", "webhook:alerts:owner");
  const notified: string[] = [];
  const sent: Array<{ target: string; text: string }> = [];
  const settled: Array<{ handle: unknown; outcome: unknown }> = [];
  const handle = { update: async () => {}, finish: async () => {} };
  const requester = createApprovalRequester({
    channel: { kind: "webhook", notify: async (_surfaceId, text) => { notified.push(text); } },
    harness,
    context,
    sendPrompt: async (target, prompt, received) => {
      sent.push({ target, text: prompt.text });
      assert.equal(received.callId, request.callId);
      return handle;
    },
    onSettledPrompt: async (receivedHandle, prompt, outcome) => {
      settled.push({ handle: receivedHandle, outcome });
      assert.equal(prompt.callId, request.callId);
    },
  });
  const decision = requester(request);
  await waitForPending(request.callId);
  resolveApproval(request.callId, true, "tester");
  const outcome = await decision;
  assert.equal(outcome.kind, "approved");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.target, "webhook:alerts:owner");
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.handle, handle);
  assert.deepEqual(settled[0]?.outcome, outcome);
  assert.deepEqual(notified, []);
});

test("createApprovalRequester falls back to notify when no settled hook is provided", async () => {
  const harness = fakeHarness();
  await rememberChannelOwnerSurface(harness, context, "webhook", "webhook:alerts:owner");
  const notified: string[] = [];
  const handle = { update: async () => {}, finish: async () => {} };
  const requester = createApprovalRequester({
    channel: { kind: "webhook", notify: async (_surfaceId, text) => { notified.push(text); } },
    harness,
    context,
    sendPrompt: async () => handle,
  });
  const decision = requester(request);
  await waitForPending(request.callId);
  resolveApproval(request.callId, false, "tester");
  await decision;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notified.length, 1);
  assert.match(notified[0] ?? "", /已拒绝/);
});

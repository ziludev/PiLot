import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getChannel,
  listChannelStatuses,
  notify,
  notifyAllOwners,
  registerChannel,
  requestApproval,
  resetChannelState,
  startTurn,
  type ApprovalRequest,
  type ChannelStatus,
} from "../src/core/channel.ts";

const REQUEST: ApprovalRequest = {
  callId: "call-1",
  conversationId: 1,
  tool: "bash",
  summary: "ls",
  reason: "check",
  surfaceId: "webhook:alerts:s1",
  timeoutMs: 1000,
};

test("registered channels route notify, startTurn and approvals by surface kind", async () => {
  resetChannelState();
  const calls: string[] = [];
  const status: ChannelStatus = { kind: "webhook", enabled: true, ready: true, since: 1, flaps: 0 };
  registerChannel({
    kind: "webhook",
    notify: async (surfaceId, text) => { calls.push(`notify:${surfaceId}:${text}`); },
    startTurn: async (surfaceId, text, key) => { calls.push(`turn:${surfaceId}:${text}:${key}`); return true; },
    requestApproval: async () => ({ kind: "approved", by: "webhook" }),
    status: () => status,
    notifyOwner: async (text) => { calls.push(`owner:${text}`); },
  });
  try {
    await notify("webhook:alerts:s1", "hello");
    assert.equal(await startTurn("webhook:alerts:s1", "hi", "k1"), true);
    assert.deepEqual(await requestApproval(REQUEST), { kind: "approved", by: "webhook" });
    assert.deepEqual(getChannel("webhook")?.kind, "webhook");
    assert.deepEqual(listChannelStatuses(), [status]);
    await notifyAllOwners("boot");
    assert.deepEqual(calls, [
      "notify:webhook:alerts:s1:hello",
      "turn:webhook:alerts:s1:hi:k1",
      "owner:boot",
    ]);
  } finally {
    resetChannelState();
  }
});

test("unregistered channels fail closed for approvals and return false for turns", async () => {
  resetChannelState();
  assert.equal(await startTurn("webhook:alerts:s1", "hi", "k"), false);
  assert.deepEqual(await requestApproval(REQUEST), { kind: "denied", by: "no-decider" });
});

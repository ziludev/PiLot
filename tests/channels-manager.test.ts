import assert from "node:assert/strict";
import { test } from "node:test";
import { getChannel, resetChannelState } from "../src/core/channel.ts";
import { createChannelManager } from "../src/channels/manager.ts";

function adapter(kind: string, events: string[], failStart = false) {
  return {
    kind,
    chunkPolicy: { maxChars: 100 },
    start: async () => {
      if (failStart) throw new Error(`${kind} start failed`);
      events.push(`start:${kind}`);
    },
    stop: async () => { events.push(`stop:${kind}`); },
    notify: async () => {},
    startTurn: async () => false,
    requestApproval: async () => ({ kind: "denied", by: "test" }),
    status: () => ({ kind, enabled: true, ready: true, since: 1, flaps: 0 }),
  };
}

test("manager.start isolates one adapter failure and starts the rest", async () => {
  resetChannelState();
  const events: string[] = [];
  const bad = adapter("webhook", events, true);
  const good = adapter("feishu", events);
  const manager = createChannelManager({ runtime: {}, adapters: [bad, good] });
  try {
    await manager.start();
    assert.deepEqual(events, ["start:feishu"]);
    assert.ok(getChannel("feishu"));
    await manager.stop();
    assert.deepEqual(events, ["start:feishu", "stop:feishu"]);
  } finally {
    resetChannelState();
  }
});

test("manager isolates a malformed wecom encoding key and still starts other adapters", async () => {
  resetChannelState();
  const events: string[] = [];
  const good = adapter("feishu", events);
  const manager = createChannelManager({
    runtime: {},
    adapters: [good],
    wecom: { corpId: "corp", agentId: "1", secret: "secret", token: "token", encodingAesKey: "invalid-length-key" },
  });
  try {
    await manager.start();
    assert.deepEqual(events, ["start:feishu"]);
    assert.ok(getChannel("feishu"));
  } finally {
    await manager.stop();
    resetChannelState();
  }
});

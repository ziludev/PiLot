import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bridgeVersion, healthReport } from "../src/server/health.ts";

/**
 * /api/health is what tells the desktop client whether the agent behind the
 * bridge is alive. The client reads a failed request as "the agent is gone", so
 * this report has to come back even when the harness behind it does not: a
 * health check that throws is a false alarm about a bridge that is fine.
 */
type Runtime = Parameters<typeof healthReport>[0];

function runtimeWith(parts: {
  submissions?: Array<{ status: string; conversationId?: number }>;
  tasks?: Array<{ state: { kind: string } }>;
  chats?: Record<string, number>;
  fail?: boolean;
}): Runtime {
  const harness = {
    inspect: async () => {
      if (parts.fail === true) throw new Error("harness is down");
      return {
        submissions: parts.submissions ?? [],
        tasks: parts.tasks ?? [],
      };
    },
    snapshot: async () => {
      if (parts.fail === true) throw new Error("harness is down");
      return { chats: parts.chats ?? {} };
    },
  };
  return { harness } as unknown as Runtime;
}

const context = {} as Parameters<typeof healthReport>[1];

test("the report counts the queue, the running turns and the chats", async () => {
  const started = 1_700_000_000_000;
  const report = await healthReport(
    runtimeWith({
      submissions: [
        { status: "queued", conversationId: 7 },
        { status: "placed", conversationId: 7 },
        { status: "queued", conversationId: 9 },
      ],
      tasks: [
        { state: { kind: "running" } },
        { state: { kind: "sleeping" } },
        { state: { kind: "running" } },
        { state: { kind: "done" } },
      ],
      // Two surfaces on one conversation: a topic and the chat it grew from.
      chats: { oc_a: 7, oc_b: 7, oc_c: 9 },
    }),
    context,
    started,
    started + 11_520_000,
  );

  assert.equal(report.queueDepth, 3);
  // Only the waiting ones, and split by the chat they are waiting on.
  assert.deepEqual(report.queued, { "7": 1, "9": 1 });
  assert.equal(report.runningTurns, 2);
  assert.equal(report.conversations, 2);
  assert.equal(report.pid, process.pid);
  assert.equal(report.startedAt, new Date(started).toISOString());
  assert.equal(report.uptimeMs, 11_520_000);
  assert.equal(report.version, bridgeVersion());
});

test("the version is the one this bridge was built from", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(bridgeVersion(), pkg.version);
});

test("a broken harness comes back as zeroes, not as an error", async () => {
  // Both times are pinned: the default "now" is the real clock, and a
  // millisecond ticking over between the two reads would make this flaky.
  const now = 1_700_000_000_000;
  const report = await healthReport(runtimeWith({ fail: true }), context, now, now);
  assert.equal(report.queueDepth, 0);
  assert.deepEqual(report.queued, {});
  assert.equal(report.runningTurns, 0);
  assert.equal(report.conversations, 0);
  assert.equal(report.uptimeMs, 0);
});

test("one dead read does not blank the others", async () => {
  const started = 1_700_000_000_000;
  const runtime = {
    harness: {
      inspect: async () => {
        throw new Error("harness is down");
      },
      snapshot: async () => ({ chats: { oc_a: 7, oc_b: 7 } }),
    },
  } as unknown as Runtime;
  const report = await healthReport(runtime, context, started, started + 1000);
  assert.equal(report.queueDepth, 0, "the queue could not be read");
  assert.equal(report.runningTurns, 0);
  assert.equal(report.conversations, 1, "the chats were readable and still count");
  assert.equal(report.uptimeMs, 1000);
});

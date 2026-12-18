import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildEntry, buildHealth, buildProject, buildStray, buildSurface, buildTask } from "../src/server/wire.ts";

/**
 * The fixtures in `contract/fixtures/` are the contract: this file holds the
 * bridge's builders to them, and `client-go/internal/api/fixture_contract_test.go`
 * decodes them into the client's structs. Between the two, a field renamed on either
 * side is a red test rather than a blank cell in the window.
 *
 * The builders are called directly, not through the HTTP routes: a route would need
 * a store, a harness and a clock, and the shape is what is under test.
 */

const fixtures = resolve(import.meta.dirname, "..", "contract", "fixtures");

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8"));
}

test("health: GET /api/health sends the shape the client decodes", () => {
  assert.deepEqual(
    buildHealth({
      pid: 63291,
      startedAt: Date.parse("2026-11-28T14:02:11.480Z"),
      now: Date.parse("2026-11-28T16:35:14.907Z"),
      version: "0.4.2",
      submissions: [
        { conversationId: 12, status: "queued" },
        { conversationId: 15, status: "queued" },
        // Placed, not queued: in the depth, not in the per-chat split.
        { conversationId: 12, status: "running" },
      ],
      tasks: [
        { state: { kind: "running" }, record: { conversationId: 12 } },
        { state: { kind: "sleeping" }, record: { conversationId: 12 } },
      ],
      conversations: 3,
      feishu: { ready: true, since: 1764331331480, flaps: 0, started: true, downMs: 0 },
    }),
    fixture("health"),
  );
});

test("health: a recovered link keeps the last error, with the time it happened", () => {
  // 2026-12-07: the status read `ready: true` next to `lastError: "not connected"` and the error was
  // the previous one. Keeping it explains a lost message; the timestamp is what stops it reading as
  // current state.
  const health = buildHealth({
    pid: 1,
    startedAt: Date.parse("2026-12-07T00:00:00.000Z"),
    now: Date.parse("2026-12-07T00:10:00.000Z"),
    version: "0.4.2",
    submissions: [],
    tasks: [],
    conversations: 0,
    feishu: {
      ready: true,
      since: Date.parse("2026-12-07T00:09:00.000Z"),
      flaps: 1,
      lastError: "feishu-gw is up but not connected to Feishu",
      lastErrorAt: Date.parse("2026-12-07T00:01:00.000Z"),
      started: true,
      downMs: 0,
    },
  });
  assert.equal(health.feishu.lastError, "feishu-gw is up but not connected to Feishu");
  assert.equal(health.feishu.lastErrorAt, Date.parse("2026-12-07T00:01:00.000Z"));
});

test("surface: GET /api/state lists each chat in the shape the client decodes", () => {
  assert.deepEqual(
    buildSurface({
      surfaceId: "oc_5f2a9c1b7d",
      conversationId: 12,
      kind: "feishu",
      cost: 0.4182,
      tokens: 51240,
      title: "把 client-go 的 wire 契约钉住",
      archived: false,
      chatType: "group",
      topic: false,
      projectId: "pi-durable-agent",
    }),
    fixture("surface"),
  );
});

test("project: a project on the wire keeps every key, builtin included", () => {
  assert.deepEqual(
    buildProject({
      id: "pi-durable-agent",
      name: "pi-durable-agent",
      path: "/Users/alexwang/learn/pi-durable-agent",
      builtin: true,
      createdAt: 1764331331480,
    }),
    fixture("project"),
  );
});

test("worktree: a stray checkout on the wire, with the keys the client types", () => {
  assert.deepEqual(
    buildStray({
      dir: "/Users/alexwang/learn/pi-durable-agent/.worktrees/12",
      conversationId: 12,
      branch: "conv-12",
      ahead: 2,
      behind: 0,
      dirty: false,
      merged: false,
      occupied: true,
    }),
    fixture("worktree"),
  );
});

test("task: GET /api/tasks sends the full row, spend and owner included", () => {
  assert.deepEqual(
    buildTask({
      id: 41,
      kind: "reminder",
      conversationId: 12,
      owner: 12,
      background: false,
      state: "sleeping",
      until: 1764380000000,
      title: "提醒 alex 看 MR",
      startedAt: 1764331400000,
      spend: { cost: 0.0123, tokens: 1420 },
    }),
    fixture("task"),
  );
});

test("entry: a transcript row keeps model and data opaque", () => {
  assert.deepEqual(
    buildEntry({
      id: 811,
      kind: "pi.assistant",
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      data: { text: "契约钉住了：Go 侧严格解码这些 fixture。" },
    }),
    fixture("entry"),
  );
});

test("the optional keys are on the wire even when the bridge has nothing to say", () => {
  // `undefined` and `null` decode alike in Go, but only one of them appears in a
  // fixture diff — so the builders always write the key.
  const surface = buildSurface({
    surfaceId: "client:3",
    conversationId: 3,
    kind: "client",
    cost: 0,
    tokens: 0,
    title: "",
    archived: false,
    topic: false,
  });
  for (const key of ["threadKey", "threadParent", "chatType", "projectId", "lastStop"]) {
    assert.ok(key in surface, `${key} dropped off the wire`);
    assert.equal((surface as unknown as Record<string, unknown>)[key], null);
  }
  const task = buildTask({ id: 1, kind: "reminder", conversationId: 3, background: false, state: "sleeping" });
  for (const key of ["owner", "until", "title", "startedAt", "spend"]) {
    assert.equal((task as unknown as Record<string, unknown>)[key], null, `${key} dropped off the wire`);
  }
});

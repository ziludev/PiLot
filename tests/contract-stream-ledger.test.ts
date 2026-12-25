import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { LiveSnapshot } from "../src/core/live.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

type LiveExpect = {
  busy: boolean;
  text: string;
  thinking: string;
  activeTool: string;
  hint: string;
};

type LiveCase = {
  name: string;
  view: unknown;
  expect: LiveExpect;
};

type SequenceStep = {
  kind: string;
  raw?: { type?: string; value?: unknown; ops?: unknown[] };
  entries?: unknown[];
  expectLive?: LiveExpect;
  expectEntryIds?: number[];
  expectVersionDelta?: number;
};

type SequenceCase = {
  name: string;
  seedEntries?: unknown[];
  steps: SequenceStep[];
};

const liveCases = JSON.parse(readFileSync(join(root, "contract/fixtures/stream-live-cases.json"), "utf8")) as LiveCase[];
const sequenceCases = JSON.parse(readFileSync(join(root, "contract/fixtures/stream-sequence-cases.json"), "utf8")) as SequenceCase[];

function assertLive(name: string, snap: LiveSnapshot, expect: LiveExpect) {
  assert.equal(snap.busy, expect.busy, `${name}: busy`);
  assert.equal(snap.text, expect.text, `${name}: text`);
  assert.equal(snap.thinking ?? "", expect.thinking, `${name}: thinking`);
  assert.equal(snap.activeTool ?? "", expect.activeTool, `${name}: activeTool`);
  assert.equal(snap.activity ?? "", expect.hint, `${name}: hint`);
}

test("stream-live-cases drives readLive projections", async () => {
  const { readLive } = await import("../src/core/live.ts");
  assert.ok(Array.isArray(liveCases), "fixture must be an array");
  assert.ok(liveCases.length >= 6, "fixture must cover at least six live cases");
  for (const item of liveCases) {
    assert.equal(typeof item.name, "string");
    assert.ok(item.name.length > 0, "case name is required");
    assert.equal(typeof item.expect?.busy, "boolean", `${item.name}: expect.busy`);
    assertLive(item.name, readLive(item.view), item.expect);
  }
});

test("stream-sequence-cases has a complete shape and live projections", async () => {
  const { readLive } = await import("../src/core/live.ts");
  assert.ok(Array.isArray(sequenceCases), "fixture must be an array");
  assert.ok(sequenceCases.length >= 5, "fixture must cover at least five sequence cases");
  for (const item of sequenceCases) {
    assert.equal(typeof item.name, "string");
    assert.ok(item.name.length > 0, "case name is required");
    assert.ok(Array.isArray(item.steps) && item.steps.length > 0, `${item.name}: steps`);
    for (const [index, step] of item.steps.entries()) {
      const where = `${item.name}[${index}]`;
      assert.ok(step.kind === "frame" || step.kind === "page", `${where}: kind`);
      if (step.kind === "frame") {
        assert.ok(step.raw !== undefined && typeof step.raw === "object", `${where}: raw`);
        assert.ok(step.raw.type === "value" || step.raw.type === "ops", `${where}: raw.type`);
        if (step.raw.type === "value") {
          assert.ok(step.raw.value !== undefined && typeof step.raw.value === "object", `${where}: raw.value`);
          if (step.expectLive !== undefined) assertLive(where, readLive(step.raw.value), step.expectLive);
        } else {
          assert.ok(Array.isArray(step.raw.ops), `${where}: raw.ops`);
        }
      } else {
        assert.ok(Array.isArray(step.entries), `${where}: entries`);
      }
      if (step.expectEntryIds !== undefined) assert.ok(Array.isArray(step.expectEntryIds), `${where}: expectEntryIds`);
      if (step.expectVersionDelta !== undefined) assert.equal(typeof step.expectVersionDelta, "number", `${where}: expectVersionDelta`);
      if (step.expectLive !== undefined) {
        assert.equal(typeof step.expectLive.busy, "boolean", `${where}: expectLive.busy`);
        assert.equal(typeof step.expectLive.text, "string", `${where}: expectLive.text`);
        assert.equal(typeof step.expectLive.thinking, "string", `${where}: expectLive.thinking`);
        assert.equal(typeof step.expectLive.activeTool, "string", `${where}: expectLive.activeTool`);
        assert.equal(typeof step.expectLive.hint, "string", `${where}: expectLive.hint`);
      }
    }
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { GenerationTask } from "@earendil-works/pi-durable";
import { noteDecision, takeDecisions } from "../src/decisions.ts";
import { claimDone, takeDone } from "../src/done.ts";
import {
  onTurnFinally,
  onTurnStart,
  turnEnded,
  turnLifecycleExtension,
  turnStarted,
} from "../src/turn-lifecycle.ts";

test("start hooks run once per task across multiple beforeRequest steps", () => {
  let starts = 0;
  onTurnStart((conversationId) => {
    if (conversationId === 7301) starts += 1;
  });
  turnStarted(7301, 9001);
  turnStarted(7301, 9001);
  assert.equal(starts, 1, "the same task must not reset per-turn state on every LLM step");
});

test("a new task resets stale per-turn state even if the previous turn never ended", () => {
  let starts = 0;
  onTurnStart((conversationId) => {
    if (conversationId === 7303) starts += 1;
  });
  turnStarted(7303, 9002);
  turnStarted(7303, 9003);
  assert.equal(starts, 2, "a different task must reset stale per-turn state");
});

test("cleanup runs explicitly after the caller consumed decisions and done, and clears both", () => {
  let cleaned = 0;
  onTurnFinally((conversationId) => {
    if (conversationId === 7302) cleaned += 1;
  });
  turnStarted(7302, 9004);
  noteDecision("7302", { kind: "approval", text: "问了 owner" });
  claimDone("7302", { met: true, why: "ok", at: 1 });

  // The run has settled but the caller has not read the turn's own results yet.
  const entry = turnLifecycleExtension.hooks?.find((hook) => hook.task === GenerationTask);
  const handlers = entry?.handlers as { afterRun?: unknown } | undefined;
  assert.equal(handlers?.afterRun, undefined, "turn-lifecycle must not clear results in afterRun");
  assert.equal(takeDecisions("7302").length, 1);
  assert.equal(takeDone("7302")?.met, true);

  turnEnded(7302);
  assert.equal(cleaned, 1);
  noteDecision("7302", { kind: "approval", text: "上一轮的残留" });
  turnEnded(7302);
  assert.deepEqual(takeDecisions("7302"), [], "turn end clears per-turn state after settlement");
});

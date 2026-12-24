import assert from "node:assert/strict";
import { test } from "node:test";
import { noteDecision, takeDecisions } from "../src/core/decisions.ts";
import { claimDone, takeDone } from "../src/extensions/done.ts";
import {
  onTurnFinally,
  onTurnStart,
  turnEnded,
  turnLifecycleExtension,
  turnStarted,
} from "../src/extensions/turn-lifecycle.ts";

test("start hooks run once per turnStarted call and never from a task hook", () => {
  let starts = 0;
  onTurnStart((conversationId) => {
    if (conversationId === 7301) starts += 1;
  });
  turnStarted(7301);
  turnStarted(7301);
  assert.equal(starts, 2, "each explicit turn start resets per-turn state");
  assert.deepEqual(
    turnLifecycleExtension.hooks,
    [],
    "turn lifecycle must not react to task step hooks",
  );
});

test("cleanup runs explicitly after the caller consumed decisions and done, and clears both", () => {
  let cleaned = 0;
  onTurnFinally((conversationId) => {
    if (conversationId === 7302) cleaned += 1;
  });
  turnStarted(7302);
  noteDecision("7302", { kind: "approval", text: "问了 owner" });
  claimDone("7302", { met: true, why: "ok", at: 1 });

  // The run has settled but the caller has not read the turn's own results yet.
  assert.equal(takeDecisions("7302").length, 1);
  assert.equal(takeDone("7302")?.met, true);

  turnEnded(7302);
  assert.equal(cleaned, 1);
  noteDecision("7302", { kind: "approval", text: "上一轮的残留" });
  turnEnded(7302);
  assert.deepEqual(takeDecisions("7302"), [], "turn end clears per-turn state after settlement");
});

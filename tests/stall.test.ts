import assert from "node:assert/strict";
import { test } from "node:test";
import { DRY_STEPS, ESCALATE_STEPS, WARN_EVERY, forgetStreak, noteCall, stallWarning } from "../src/extensions/stall.ts";

const CALLS = 1;

test("the stall threshold matches the prompt's wrap-up budget", () => {
  assert.equal(DRY_STEPS, 12);
  assert.equal(WARN_EVERY, 10);
});

test("a long read-through is left alone until it stops being a read-through", () => {
  forgetStreak(CALLS);
  const warned: number[] = [];
  for (let call = 1; call <= DRY_STEPS * 3; call += 1) {
    const out = noteCall(CALLS, "read", 1_000 + call);
    if (out.warned) warned.push(out.dry);
  }
  assert.deepEqual(
    warned,
    [DRY_STEPS, DRY_STEPS + WARN_EVERY, DRY_STEPS + WARN_EVERY * 2],
    `says it, then says it again every ${WARN_EVERY}`,
  );
});

test("writing something puts the count back to zero", () => {
  forgetStreak(CALLS);
  for (let call = 0; call < DRY_STEPS; call += 1) noteCall(CALLS, "bash", 1_000 + call);
  assert.equal(noteCall(CALLS, "edit", 2_000).dry, 0);
  // The warning does not fire on the first dry call after a write, however late the run is.
  assert.equal(noteCall(CALLS, "read", 2_001).warned, false);
});

test("a pause between calls is a new run, not the same streak", () => {
  forgetStreak(CALLS);
  for (let call = 0; call < DRY_STEPS - 1; call += 1) noteCall(CALLS, "read", 0);
  const later = noteCall(CALLS, "read", 11 * 60_000);
  assert.equal(later.dry, 1, "an hour-old habit says nothing about this turn");
  assert.equal(later.warned, false);
});

test("what the run is told names the number and asks for a wrap-up, not a new tool", () => {
  const line = stallWarning(DRY_STEPS);
  assert.match(line, new RegExp(`连续 ${DRY_STEPS} 步只读没写`));
  assert.match(line, /停下来说清卡在哪/);
  assert.doesNotMatch(line, /bash/, "it must not read as if alex asked");
});

test("a run that ignored the reminder is told to answer, not to wrap up again", () => {
  const soft = stallWarning(DRY_STEPS);
  const hard = stallWarning(ESCALATE_STEPS);
  assert.notEqual(hard, soft, "the second line must not be the same text the run already ignored");
  assert.match(hard, new RegExp(`连续 ${ESCALATE_STEPS} 步只读没写`));
  assert.match(hard, /停止调用任何工具/);
  assert.match(hard, /不要再查同一个东西/);
  assert.match(stallWarning(DRY_STEPS), /停下来说清卡在哪/, "the first warning keeps its softer wording");
});

test("one conversation's streak does not count another's", () => {
  forgetStreak(7);
  forgetStreak(8);
  for (let call = 0; call < DRY_STEPS - 1; call += 1) noteCall(7, "read", 1_000);
  assert.equal(noteCall(8, "read", 1_001).dry, 1);
});

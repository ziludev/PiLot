import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BLOCK_LIMIT,
  READ_BLOCK,
  READ_RUN,
  batchingHint,
  blockSerialRead,
  forgetReads,
  noteReadCall,
  serialReads,
  serialReminder,
} from "../src/batching.ts";

/**
 * The hint existed since 11-21 and was ignored 696 times by 11-24 (476 of them in a single day), so
 * what it says matters as much as when it fires: it has to ask for the next request, not for a habit.
 * A found result line was still not enough by 11-28, so the streak is now also carried into the
 * request and, past READ_BLOCK, a single read is refused outright.
 */

test("a run of reads is counted, and the result hint fires once — on the sixth", () => {
  forgetReads(7);
  const counts = Array.from({ length: 12 }, (_, index) => noteReadCall(7, "read", 1_000 + index));
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(counts.filter((count) => count === READ_RUN).length, 1);
});

test("a progress tool ends the run, so a long turn is not warned about forever", () => {
  forgetReads(8);
  for (let index = 0; index < READ_RUN - 1; index += 1) noteReadCall(8, "read", 1_000 + index);
  assert.equal(noteReadCall(8, "edit", 1_020), 0);
  assert.equal(serialReads(8, 1_021), 0);
  assert.equal(noteReadCall(8, "read", 1_021), 1);
});

test("a pause longer than the staleness window is a new run", () => {
  forgetReads(9);
  noteReadCall(9, "read", 1_000);
  noteReadCall(9, "read", 1_001);
  assert.equal(serialReads(9, 1_001 + 11 * 60_000), 0);
});

test("past READ_BLOCK a single read is refused, a limited number of times per streak", () => {
  forgetReads(10);
  for (let index = 0; index < READ_BLOCK - 1; index += 1) noteReadCall(10, "read", 2_000 + index);
  assert.equal(blockSerialRead(10, "read", 2_100), undefined, "still under the limit");

  noteReadCall(10, "read", 2_101);
  const blocked = Array.from({ length: BLOCK_LIMIT + 1 }, (_, index) => blockSerialRead(10, "bash", 2_102 + index));
  assert.match(blocked[0] ?? "", /没执行/);
  assert.equal(blocked[0]?.includes(String(READ_BLOCK)), true);
  assert.equal(blocked.filter((reason) => reason !== undefined).length, BLOCK_LIMIT);
  assert.equal(blocked.at(-1), undefined, "the budget is spent, so the call goes through");

  // A refusal is not a read: the streak that the reason quotes is the one that was already there.
  assert.equal(serialReads(10, 2_110), READ_BLOCK);
  // A progress tool hands the budget back for the next streak.
  noteReadCall(10, "write", 2_111);
  for (let index = 0; index < READ_BLOCK; index += 1) noteReadCall(10, "read", 2_200 + index);
  assert.match(blockSerialRead(10, "read", 2_300) ?? "", /没执行/);
});

test("a progress tool is never refused, however long the streak", () => {
  forgetReads(11);
  for (let index = 0; index < READ_BLOCK + 4; index += 1) noteReadCall(11, "read", 3_000 + index);
  assert.equal(blockSerialRead(11, "edit", 3_100), undefined);
});

test("the request carries the live state, not a copy in the history", () => {
  assert.equal(serialReminder(READ_RUN - 1), undefined);
  const early = serialReminder(READ_RUN) ?? "";
  assert.match(early, new RegExp(`连续 ${READ_RUN} 次`));
  assert.match(early, new RegExp(String(READ_BLOCK)));
  assert.match(early, /同一条消息/);
  const late = serialReminder(READ_BLOCK + 3) ?? "";
  assert.match(late, /会被拒绝执行/);
  assert.doesNotMatch(late, /再攒到/);
});

test("the hint asks for the next request, not for a habit", () => {
  const hint = batchingHint();
  assert.match(hint, /现在/);
  assert.match(hint, /同一条消息里放多个工具调用/);
  assert.doesNotMatch(hint, /下次/);
});

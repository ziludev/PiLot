import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BLOCK_LIMIT,
  READ_BLOCK,
  READ_RUN,
  batchingExtension,
  batchingHint,
  blockSerialRead,
  forgetReads,
  noteCall,
  noteReadCall,
  noteRound,
  serialReads,
  serialReminder,
} from "../src/extensions/batching.ts";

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

test("a round of six calls is one round, not six serial reads", () => {
  forgetReads(14);
  const counts = [1, 2, 3, 4, 5, 6].map((index) => noteCall(14, "read", 6, 6_000 + index));
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0], "no call of a batch extends the streak");
  assert.equal(serialReads(14, 6_010), 0);
});

test("a batch ends a streak that was already long, and counts as nothing itself", () => {
  forgetReads(15);
  for (let index = 0; index < READ_RUN - 1; index += 1) noteCall(15, "read", 1, 7_000 + index);
  assert.equal(serialReads(15, 7_010), READ_RUN - 1);
  assert.equal(noteCall(15, "read", 3, 7_011), 0);
  assert.equal(serialReads(15, 7_012), 0, "the batch is the behaviour asked for, so the streak is over");
});

test("six rounds of one call still reach the hint", () => {
  forgetReads(16);
  const counts = Array.from({ length: READ_RUN }, (_, index) => noteCall(16, "read", 1, 8_000 + index));
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6]);
});

test("a round whose size could not be read still counts the call", () => {
  forgetReads(17);
  assert.equal(noteCall(17, "read", undefined, 9_000), 1);
  assert.equal(noteCall(17, "read", undefined, 9_001), 2);
});

test("a pause longer than the staleness window is a new run", () => {
  forgetReads(9);
  noteReadCall(9, "read", 1_000);
  noteReadCall(9, "read", 1_001);
  assert.equal(serialReads(9, 1_001 + 11 * 60_000), 0);
});

test("past READ_BLOCK a round of one read is refused, once per round and twice per streak", () => {
  forgetReads(10);
  for (let index = 0; index < READ_BLOCK - 1; index += 1) noteReadCall(10, "read", 2_000 + index);
  assert.equal(blockSerialRead(10, "read", 2_100), undefined, "still under the limit");

  noteReadCall(10, "read", 2_101);
  noteRound(10, 1, 2_102);
  const first = blockSerialRead(10, "read", 2_103) ?? "";
  assert.match(first, /没执行/);
  assert.equal(first.includes(String(READ_BLOCK)), true);
  // The second call of the same round is the answer arriving, not another single read.
  assert.equal(blockSerialRead(10, "read", 2_104), undefined);

  noteRound(10, 1, 2_105);
  assert.match(blockSerialRead(10, "read", 2_106) ?? "", /没执行/);
  noteRound(10, 1, 2_107);
  assert.equal(blockSerialRead(10, "read", 2_108), undefined, "the budget is spent, so it runs");

  // A refusal is not a read: the streak that the reason quotes is the one that was already there.
  assert.equal(serialReads(10, 2_110), READ_BLOCK);
  // A progress tool hands the budget back for the next streak.
  noteReadCall(10, "write", 2_111);
  for (let index = 0; index < READ_BLOCK; index += 1) noteReadCall(10, "read", 2_200 + index);
  noteRound(10, 1, 2_300);
  assert.match(blockSerialRead(10, "read", 2_301) ?? "", /没执行/);
});

test("a round of two calls is compliance: it ends the streak and nothing is refused after it", () => {
  forgetReads(12);
  for (let index = 0; index < READ_BLOCK + 3; index += 1) noteReadCall(12, "read", 4_000 + index);
  noteRound(12, 3, 4_100);
  assert.equal(serialReads(12, 4_101), 0, "a batch is the behaviour the guard exists for");
  assert.equal(blockSerialRead(12, "read", 4_102), undefined);
});

test("a batch hands the refusal budget back, so a later run can be refused again", () => {
  forgetReads(13);
  for (let index = 0; index < READ_BLOCK + 2; index += 1) noteReadCall(13, "read", 5_000 + index);
  noteRound(13, 1, 5_100);
  assert.match(blockSerialRead(13, "read", 5_101) ?? "", /没执行/);
  noteRound(13, 1, 5_102);
  assert.match(blockSerialRead(13, "read", 5_103) ?? "", /没执行/);
  noteRound(13, 1, 5_104);
  assert.equal(blockSerialRead(13, "read", 5_105), undefined, "the budget is spent");

  // Two calls in one request is compliance: nothing is left over for the next streak.
  noteRound(13, 2, 5_106);
  assert.equal(blockSerialRead(13, "read", 5_107), undefined);
  assert.equal(serialReads(13, 5_107), 0);
  for (let index = 0; index < READ_BLOCK; index += 1) noteReadCall(13, "read", 5_200 + index);
  noteRound(13, 1, 5_300);
  assert.match(blockSerialRead(13, "read", 5_301) ?? "", /没执行/, "a fresh streak can be refused again");
});

test("a progress tool is never refused, however long the streak", () => {
  forgetReads(11);
  for (let index = 0; index < READ_BLOCK + 4; index += 1) noteReadCall(11, "read", 3_000 + index);
  noteRound(11, 1, 3_050);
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

/**
 * The functions above can be right while the wiring is not: `afterTool` is where the round is known,
 * and the test that matters is that the hook the app installs hands that round to the count. A fake
 * api answers `snapshot` with a live doc whose `tools` are the calls one request carried.
 */
type WiredAfterTool = (
  call: { name: string },
  result: { output?: { type: string; text: string }[]; diagnostics?: { code?: string }[] },
  api: { conversationId: number; snapshot: () => Promise<{ tools: { name: string }[] }> },
  context: object,
) => Promise<{ output?: { type: string; text: string }[] } | undefined>;

function wiredAfterTool(): WiredAfterTool {
  const entry = batchingExtension.hooks.find((candidate) => candidate.task === "pi.tool");
  assert.ok(entry !== undefined, "the batching extension hooks the tool task");
  const after = (entry.handlers as { afterTool?: WiredAfterTool }).afterTool;
  assert.ok(after !== undefined, "and it has an afterTool hook");
  return after;
}

test("the wired hook reads the round, so a request of three reads extends nothing", async () => {
  const afterTool = wiredAfterTool();
  forgetReads(18);
  const api = { conversationId: 18, snapshot: async () => ({ tools: [{ name: "read" }, { name: "read" }, { name: "read" }] }) };
  for (let index = 0; index < 3; index += 1) {
    assert.equal(await afterTool({ name: "read" }, { output: [] }, api, {}), undefined);
  }
  assert.equal(serialReads(18, Date.now()), 0);
});

test("the wired hook still counts a round of one, and hints on the sixth", async () => {
  const afterTool = wiredAfterTool();
  forgetReads(19);
  const api = { conversationId: 19, snapshot: async () => ({ tools: [{ name: "read" }] }) };
  for (let index = 0; index < READ_RUN - 1; index += 1) {
    assert.equal(await afterTool({ name: "read" }, { output: [] }, api, {}), undefined);
  }
  const hint = await afterTool({ name: "read" }, { output: [] }, api, {});
  assert.equal(serialReads(19, Date.now()), READ_RUN);
  assert.match(hint?.output?.[0]?.text ?? "", /刚才 6 次只读调用是一条一条发的/);
});

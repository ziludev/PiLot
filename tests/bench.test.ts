import assert from "node:assert/strict";
import test from "node:test";
import { humanMs, parseLogLine, parseSamples, parseWorkload, percentile, stat, topTools } from "../src/runtime/bench.ts";

const log = (...lines: string[]): string[] => lines;

test("parseLogLine reads the bridge's own timestamp format and ignores stack traces", () => {
  const line = parseLogLine('[2026-12-13 22:44:10] [feishu] turn start {"chatId":"oc_1"}');
  assert.equal(line?.scope, "feishu");
  assert.equal(line?.message, 'turn start {"chatId":"oc_1"}');
  assert.equal(line?.at.getHours(), 22);
  assert.equal(parseLogLine("    at process.processTicksAndRejections"), undefined);
});

test("a turn's card is charged to the turn that just started", () => {
  const samples = parseSamples(
    log(
      "[2026-12-13 10:00:00] [feishu] turn start {}",
      "[2026-12-13 10:00:02] [feishu] card created om_a",
      '[2026-12-13 10:00:09] [feishu] final card patched {"cardId":"om_a","attempts":2}',
      '[2026-12-13 10:00:10] [feishu] settled {"status":"done","seconds":9.5}',
    ),
  );
  assert.deepEqual(samples.toCard, [2000]);
  assert.deepEqual(samples.toAnswer, [7000]);
  assert.deepEqual(samples.attempts, [2]);
  assert.deepEqual(samples.seconds, [9.5]);
  assert.equal(samples.turns, 1);
  assert.equal(samples.cards, 1);
});

test("a turn that dies before its card does not inflate the next card's latency", () => {
  const samples = parseSamples(
    log(
      "[2026-12-13 10:00:00] [feishu] turn start {}",
      "[2026-12-13 10:03:00] [feishu] conversation too long, compacting {}",
      "[2026-12-13 10:03:05] [feishu] turn start {}",
      "[2026-12-13 10:03:06] [feishu] card created om_b",
    ),
  );
  assert.deepEqual(samples.toCard, [1000]);
});

test("230020 lines are counted once and not mistaken for a turn", () => {
  const samples = parseSamples(
    log(
      "[2026-12-11 23:34:59] [feishu] ERROR stream patch failed patch failed: feishu 230020: frequency limit",
      "[2026-12-11 23:35:01] [feishu] ERROR stream patch failed patch failed: feishu 230020: frequency limit",
    ),
  );
  assert.equal(samples.rateLimited, 2);
  assert.equal(samples.turns, 0);
});

test("since drops lines older than the window", () => {
  const lines = log(
    "[2026-12-01 10:00:00] [feishu] turn start {}",
    "[2026-12-01 10:00:01] [feishu] card created om_old",
    "[2026-12-13 10:00:00] [feishu] turn start {}",
    "[2026-12-13 10:00:01] [feishu] card created om_new",
  );
  const samples = parseSamples(lines, new Date(2026, 11, 10).getTime());
  assert.equal(samples.turns, 1);
  assert.equal(samples.cards, 1);
});

test("turns.jsonl becomes per-turn workload and a tool histogram", () => {
  const workload = parseWorkload([
    '{"at":"2026-12-13T10:00:00Z","rounds":3,"calls":4,"tools":{"bash":2,"read":2}}',
    '{"at":"2026-12-13T11:00:00Z","rounds":5,"calls":6,"tools":{"bash":5,"read":1}}',
    "not json",
  ]);
  assert.equal(workload.rows, 2);
  assert.deepEqual(workload.rounds, [3, 5]);
  assert.deepEqual(workload.tools, { bash: 7, read: 3 });
  assert.deepEqual(topTools(workload.tools, 1), [{ tool: "bash", calls: 7 }]);
});

test("percentile is nearest-rank, so every answer is a value that happened", () => {
  assert.equal(percentile([], 50), undefined);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
  assert.deepEqual(stat([1, 2, 3, 4]), { n: 4, p50: 2, p95: 4 });
});

test("humanMs switches units where a reader would", () => {
  assert.equal(humanMs(420), "420ms");
  assert.equal(humanMs(1500), "1.5s");
  assert.equal(humanMs(83_200), "1m23s");
});

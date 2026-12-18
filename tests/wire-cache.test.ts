import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheSummary } from "../src/server/wire.ts";

test("a cache summary adds every model's prompt tokens, cached and uncached", () => {
  const summary = cacheSummary({
    models: {
      "magpie/a": { input: 1_000, cacheRead: 9_000 },
      "magpie/b": { input: 0, cacheRead: 30_000 },
    },
  });
  assert.equal(summary.promptTokens, 40_000);
  assert.equal(summary.cacheRead, 39_000);
  assert.equal(summary.hitRate, 0.975);
});

test("an empty ledger is a zero rate, not a division by zero", () => {
  assert.deepEqual(cacheSummary({}), { promptTokens: 0, cacheRead: 0, hitRate: 0 });
  assert.deepEqual(cacheSummary({ models: {} }), { promptTokens: 0, cacheRead: 0, hitRate: 0 });
});

test("a prompt that was never cached reports zero, not a full miss rate of one", () => {
  const summary = cacheSummary({ models: { "magpie/a": { input: 5_000 } } });
  assert.equal(summary.cacheRead, 0);
  assert.equal(summary.hitRate, 0);
});

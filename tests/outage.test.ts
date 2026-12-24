import { strict as assert } from "node:assert";
import { test } from "node:test";

import { failureLine, lastModelError } from "../src/runtime/outage.ts";

const assistant = (fields: Record<string, unknown>) => ({ role: "assistant", timestamp: 1, ...fields });

test("only a failed newest answer explains a turn that produced nothing", () => {
  assert.equal(
    lastModelError([{ role: "user" }, assistant({ stopReason: "error", errorMessage: '429 {"error":{"type":"overloaded_error"}}' })]),
    '429 {"error":{"type":"overloaded_error"}}',
  );
  // It answered: whatever failed earlier is history, not this turn.
  assert.equal(lastModelError([assistant({ stopReason: "error", errorMessage: "503" }), assistant({ stopReason: "stop" })]), undefined);
  assert.equal(lastModelError([assistant({ stopReason: "stop" })]), undefined);
  assert.equal(lastModelError([]), undefined);
  assert.equal(lastModelError(undefined), undefined);
  assert.equal(lastModelError([null, 7, "text"]), undefined);
});

test("the line names the cause and tells the person what to do", () => {
  const quota = failureLine("insufficient_quota: you exceeded your current quota");
  assert.ok(quota !== undefined);
  assert.match(quota, /额度/);
  assert.match(quota, /继续/);

  const network = failureLine("fetch failed: read ECONNRESET");
  assert.ok(network !== undefined);
  assert.match(network, /网络/);

  assert.equal(failureLine(undefined), undefined);
  assert.equal(failureLine("   "), undefined);
});

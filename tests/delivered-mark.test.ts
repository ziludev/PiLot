import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * 12-25 10:43 and 14:54: `restart-later` saw a turn settle (submission no longer queued/placed)
 * while the Feishu handler was still writing the answer card, killed the process mid-delivery, the
 * pending-card clear failed with "Session is closed", and the next boot delivered the same
 * already-completed answer again as 「已完成（重启后补发）」.
 *
 * The live path now records `delivered` right after the answer is posted (as recovery already
 * did), and the shutdown waits for in-flight handlers before closing the runtime.
 */
const settle = readFileSync(new URL("../src/feishu/settle.ts", import.meta.url), "utf8");
const inbound = readFileSync(new URL("../src/feishu/inbound.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

test("every live delivery marks the card delivered right after the answer is posted", () => {
  const calls = settle.split("await deliverAnswer(").slice(1);
  assert.equal(calls.length, 4, "the four settle exits should all still deliver through deliverAnswer");
  for (const call of calls) {
    const mark = call.indexOf("await markDelivered(");
    assert.ok(mark > 0, "a deliverAnswer exit without markDelivered can be re-posted by the next boot");
    const ping = call.indexOf("await ping(");
    assert.ok(ping === -1 || mark < ping, "markDelivered must land before the ping");
  }
});

test("the error card is marked delivered too, or the next boot posts it again", () => {
  assert.match(
    inbound,
    /await deliverAnswer\([\s\S]{0,900}?markCardDelivered\(runtime\.harness, context, prepared\.requestId, false\)/,
  );
});

test("shutdown drains in-flight handlers before closing the runtime", () => {
  const drain = main.indexOf("await drainHandlers(");
  const close = main.indexOf("await runtime.close()");
  assert.ok(drain > 0 && close > 0 && drain < close, "drainHandlers must run before runtime.close()");
});

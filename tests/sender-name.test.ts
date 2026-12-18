import assert from "node:assert/strict";
import { test } from "node:test";
import { senderName, setLarkClient } from "../src/feishu/parsing.ts";

/**
 * The contact lookup returns 400 for an open_id the app cannot read as a user (an external member
 * of a group). That answer is cached as a miss for MISS_TTL_MS like a nameless 200; otherwise every
 * message from them re-requests the API and logs the whole axios error (32 times for one member).
 */
test("a 400 from the contact API is cached as a missing name instead of retried per message", async () => {
  let calls = 0;
  setLarkClient({
    request: async () => {
      calls += 1;
      throw Object.assign(new Error("Request failed with status code 400"), { response: { status: 400 } });
    },
  } as never);
  assert.equal(await senderName("ou_missing_400_probe"), undefined);
  assert.equal(await senderName("ou_missing_400_probe"), undefined);
  assert.equal(calls, 1, "the second lookup must be answered from the negative cache");
});

test("a transient name lookup failure is not cached", async () => {
  let calls = 0;
  setLarkClient({
    request: async () => {
      calls += 1;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    },
  } as never);
  assert.equal(await senderName("ou_transient_probe"), undefined);
  assert.equal(await senderName("ou_transient_probe"), undefined);
  assert.equal(calls, 2, "a network failure must be retried on the next message");
});

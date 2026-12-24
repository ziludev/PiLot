import { strict as assert } from "node:assert";
import { test } from "node:test";

import { ASK_TTL_MS, createPendingAsks } from "../src/core/pending-ask.ts";

const start = Date.UTC(2026, 11, 8, 6, 43, 0);
type Event = { message: { message_id: string } };

test("the question behind an access card is answered once, when the chat opens", () => {
  const asks = createPendingAsks<Event>();
  const event = { message: { message_id: "om_1" } };
  asks.remember("oc_1", event, "这个接口为什么 403", start);
  const claim = asks.claim("oc_1", start + 60_000);
  assert.equal(claim?.event, event);
  assert.equal(claim?.text, "这个接口为什么 403");
  // A second click on the same card (or a second card for the same chat) has nothing left to say.
  assert.equal(asks.claim("oc_1", start + 60_000), undefined);
});

test("an hour later the question is stale and stays unanswered", () => {
  const asks = createPendingAsks<Event>();
  asks.remember("oc_2", { message: { message_id: "om_2" } }, "在吗", start);
  assert.equal(asks.claim("oc_2", start + ASK_TTL_MS + 1), undefined);
  assert.equal(asks.size(), 0);
});

test("the newest question in a chat is the one that gets answered", () => {
  const asks = createPendingAsks<Event>();
  asks.remember("oc_3", { message: { message_id: "om_old" } }, "第一个问题", start);
  asks.remember("oc_3", { message: { message_id: "om_new" } }, "第二个问题", start + 1_000);
  assert.equal(asks.claim("oc_3", start + 2_000)?.text, "第二个问题");
  assert.equal(asks.size(), 0);
});

test("only so many cards can be waiting; the oldest chat falls off", () => {
  const asks = createPendingAsks<Event>({ limit: 2 });
  asks.remember("oc_a", { message: { message_id: "a" } }, "a", start);
  asks.remember("oc_b", { message: { message_id: "b" } }, "b", start + 1);
  asks.remember("oc_c", { message: { message_id: "c" } }, "c", start + 2);
  assert.equal(asks.size(), 2);
  assert.equal(asks.claim("oc_a", start + 3), undefined);
  assert.equal(asks.claim("oc_c", start + 3)?.text, "c");
});

test("a chat with no id is not remembered at all", () => {
  const asks = createPendingAsks<Event>();
  asks.remember("", { message: { message_id: "om_x" } }, "?", start);
  assert.equal(asks.size(), 0);
});

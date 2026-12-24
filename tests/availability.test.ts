import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  COSTLY_TRIES,
  FIRST_GAP_MS,
  GIVE_UP_MS,
  MAX_GAP_MS,
  MINUTE,
  backNote,
  causeOf,
  decide,
  gapMs,
  namedWait,
  retryPolicy,
  waitingLine,
} from "../src/core/availability.ts";

test("the five causes are told apart by what the provider said", () => {
  assert.equal(causeOf("insufficient_quota: you exceeded your current quota"), "quota");
  // A 429 that names the monthly quota is a quota problem: waiting will not help.
  assert.equal(causeOf('429 {"code": "1308", "message": "usage limit reached"}'), "quota");
  assert.equal(causeOf("Error 429: rate limit exceeded, too many requests"), "overloaded");
  assert.equal(causeOf('503 {"type":"error","error":{"type":"overloaded_error"}}'), "overloaded");
  assert.equal(causeOf("fetch failed: read ECONNRESET"), "network");
  assert.equal(causeOf("getaddrinfo ENOTFOUND api.example.com"), "network");
  assert.equal(causeOf("Request timed out after 600s"), "timeout");
  assert.equal(causeOf("something nobody has seen before"), "other");
  assert.equal(causeOf(""), "other");
});

test("a named wait is read from the headers, the body, and the reset wording", () => {
  assert.equal(namedWait('{"retry-after-ms": "1500"}'), 1_500);
  assert.equal(namedWait('{"retry-after": "30"}'), 30_000);
  assert.equal(namedWait("please retry again in 2m"), 2 * MINUTE);
  assert.equal(namedWait("try again in 45 seconds"), 45_000);
  assert.equal(namedWait("your quota resets in 3h"), 3 * 60 * MINUTE);
  const now = Date.parse("2026-12-08T00:00:00Z");
  assert.equal(namedWait("retry-after: Mon, 08 Dec 2026 00:01:00 GMT", now), 60_000);
  // Nothing named: the doubling schedule decides.
  assert.equal(namedWait("overloaded"), undefined);
});

test("the schedule doubles from two seconds and stops at five minutes", () => {
  assert.equal(gapMs(1), FIRST_GAP_MS);
  assert.equal(gapMs(2), 2 * FIRST_GAP_MS);
  assert.equal(gapMs(3), 4 * FIRST_GAP_MS);
  assert.equal(gapMs(9), MAX_GAP_MS);
  assert.equal(gapMs(99), MAX_GAP_MS);
});

test("the harness policy is the one this module argues for", () => {
  const policy = retryPolicy();
  assert.equal(policy.baseDelayMs, FIRST_GAP_MS);
  assert.equal(policy.maxAgentDelayMs, MAX_GAP_MS);
  assert.ok(policy.maxRetries > 3, "three tries is seconds of patience, not a turn's");
});

test("a named wait beats the schedule, because ten minutes is not two seconds", () => {
  const outage = { since: 1_000, tries: 1, costly: 0 };
  assert.deepEqual(decide(outage, 10 * MINUTE, 1_000), { kind: "wait", ms: 10 * MINUTE });
  assert.deepEqual(decide(outage, undefined, 1_000), { kind: "wait", ms: 2 * FIRST_GAP_MS });
});

test("a request that may have been billed is repeated three times at most", () => {
  const since = 1_000;
  assert.equal(decide({ since, tries: 0, costly: COSTLY_TRIES - 1 }, undefined, since).kind, "wait");
  assert.deepEqual(decide({ since, tries: 0, costly: COSTLY_TRIES }, undefined, since), { kind: "giveUp", why: "costly" });
  // Even a named wait does not buy a fourth costly try.
  assert.deepEqual(decide({ since, tries: 0, costly: COSTLY_TRIES }, 5 * MINUTE, since), { kind: "giveUp", why: "costly" });
});

test("a day of waiting is the end of the turn", () => {
  const since = 0;
  assert.equal(decide({ since, tries: 3, costly: 0 }, undefined, GIVE_UP_MS - 1).kind, "wait");
  assert.deepEqual(decide({ since, tries: 3, costly: 0 }, undefined, GIVE_UP_MS), { kind: "giveUp", why: "tooLong" });
});

test("both things a person can be told say which cause and that nothing was lost", () => {
  const waiting = waitingLine("overloaded", 3 * MINUTE);
  assert.match(waiting, /过载/);
  assert.match(waiting, /3 分钟/);
  assert.match(waiting, /没丢/);

  const back = backNote("network", 12 * MINUTE, Date.parse("2026-12-08T04:00:00Z"));
  assert.match(back, /网络/);
  assert.match(back, /12 分钟/);
  assert.match(back, /不是用户没说话/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createChatInfoCache,
  createFeishuBridgeState,
  createThreadReadGuard,
  markFeishuNotReady,
  markFeishuReady,
  withKeyedOnce,
  type FeishuStatus,
} from "../src/feishu/state.ts";

test("continuing a card releases its lock even when the run throws", async () => {
  const active = new Set<string>();
  await assert.rejects(
    withKeyedOnce(active, "card-1", async () => {
      throw new Error("finish failed");
    }),
  );
  assert.equal(active.has("card-1"), false);
  const ran = await withKeyedOnce(active, "card-1", async () => "ran");
  assert.equal(ran, "ran");
  assert.equal(active.has("card-1"), false);
});

test("a duplicate card click does not enter a second continue while one is running", async () => {
  const active = new Set<string>();
  let release!: () => void;
  const first = withKeyedOnce(active, "card-1", () => new Promise<void>((resolve) => (release = resolve)));
  const second = await withKeyedOnce(active, "card-1", async () => "should not run");
  assert.equal(second, undefined);
  release();
  await first;
  assert.equal(active.has("card-1"), false);
});

test("chat info failures are not cached, and concurrent lookups are coalesced", async () => {
  let now = 1_000;
  let lookups = 0;
  let stored = 0;
  let fail = true;
  let resolveLookup!: (value: { name: string } | undefined) => void;
  const cache = createChatInfoCache({
    ttlMs: 100,
    limit: 2,
    now: () => now,
    lookup: async () => {
      lookups += 1;
      if (fail) return undefined;
      if (lookups === 1) return await new Promise<{ name: string } | undefined>((resolve) => (resolveLookup = resolve));
      return { name: "群" };
    },
    store: async () => {
      stored += 1;
    },
  });

  await cache.remember("oc_a");
  assert.equal(cache.knownCount(), 0, "a failed lookup must stay uncached");
  await cache.remember("oc_a");
  assert.equal(lookups, 2, "the next message retries after a failure");

  // Two concurrent messages for an unknown chat share one lookup.
  fail = false;
  lookups = 0;
  const one = cache.remember("oc_b");
  const two = cache.remember("oc_b");
  assert.equal(lookups, 1);
  resolveLookup?.({ name: "群" });
  await Promise.all([one, two]);
  assert.equal(stored, 1);
  assert.equal(cache.knownCount(), 1);
  await cache.remember("oc_b");
  assert.equal(lookups, 1, "a successful lookup is cached within its TTL");
  now += 101;
  await cache.remember("oc_b");
  assert.equal(lookups, 2, "the cache expires after its TTL");
});

test("thread history unsupported flag retries after its TTL", () => {
  let now = 10_000;
  const guard = createThreadReadGuard(1_000, () => now);
  assert.equal(guard.blocked(), false);
  guard.markUnsupported();
  assert.equal(guard.blocked(), true);
  now += 999;
  assert.equal(guard.blocked(), true);
  now += 1;
  assert.equal(guard.blocked(), false);
});

test("feishu status recovery clears the stale error and resets the connect time", () => {
  const status: FeishuStatus = { ready: true, connectedAt: 100, downSince: 100, flaps: 0 };
  markFeishuNotReady(status, "gateway down", 200);
  assert.equal(status.ready, false);
  assert.equal(status.flaps, 1);
  assert.equal(status.downSince, 200);
  assert.equal(status.lastError, "gateway down");
  assert.equal(status.lastErrorAt, 200);

  markFeishuReady(status, 300);
  assert.equal(status.ready, true);
  assert.equal(status.connectedAt, 300);
  assert.equal(status.lastError, undefined);
  assert.equal(status.lastErrorAt, undefined);
});

test("bridge state guards active live card removal by cardId", () => {
  const state = createFeishuBridgeState();
  const seen: string[] = [];
  state.setActiveLiveCard(1, {
    cardId: "card-a",
    at: 1,
    setStatus: (t) => seen.push(`a:set:${t}`),
    clearStatus: () => seen.push("a:clear"),
  });
  state.setActiveLiveCard(1, {
    cardId: "card-b",
    at: 2,
    setStatus: (t) => seen.push(`b:set:${t}`),
    clearStatus: () => seen.push("b:clear"),
  });
  state.clearActiveLiveCard(1, "card-a");
  state.setActiveLiveCardStatus(1, "wait");
  state.clearActiveLiveCardStatus(1);
  assert.deepEqual(seen, ["b:set:wait", "b:clear"]);

  state.clearActiveLiveCard(1, "card-b");
  state.setActiveLiveCardStatus(1, "ignored");
  assert.deepEqual(seen, ["b:set:wait", "b:clear"]);
});

test("bridge state evicts oldest pending chat cards and deduplicates unknown-thread logs", () => {
  const state = createFeishuBridgeState({ pendingChatCardLimit: 2 });
  state.rememberPendingChatCard("m1", "c1");
  state.rememberPendingChatCard("m2", "c2");
  state.rememberPendingChatCard("m3", "c3");
  assert.equal(state.getPendingChatCard("m1"), undefined);
  assert.equal(state.getPendingChatCard("m2"), "c2");
  assert.equal(state.getPendingChatCard("m3"), "c3");

  assert.equal(state.markUnknownThreadLogged("oc_x"), true);
  assert.equal(state.markUnknownThreadLogged("oc_x"), false);
  state.setTopicChat("oc_x", true);
  assert.equal(state.hasTopicChat("oc_x"), true);
  assert.equal(state.isTopicChat("oc_x"), true);
  assert.equal(state.markUnknownThreadLogged("oc_x"), true);
});

test("bridge state runOnce blocks concurrent entries and releases on throw", async () => {
  const state = createFeishuBridgeState();
  await assert.rejects(
    state.runOnce("k", async () => {
      throw new Error("boom");
    }),
  );
  const res = await state.runOnce("k", async () => 42);
  assert.equal(res, 42);
});

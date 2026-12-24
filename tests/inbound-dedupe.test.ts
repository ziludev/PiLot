import assert from "node:assert/strict";
import { test } from "node:test";

import { firstDelivery, InboundSeen, MAX_SEEN, seenCount, SEEN_WINDOW_MS } from "../src/core/inbound-dedupe.ts";

/**
 * The guard that stops one platform message from starting two turns. Feishu redelivers after a
 * reconnect, so the interesting case is not the duplicate in one process — it is the duplicate
 * after a restart, which the in-memory set this replaced could never see.
 */

const context = {} as never;
const MINUTE = 60_000;

/** The same shape tests/grants.test.ts uses: one store keyed by doc kind, reloaded as a new harness. */
function fakeHarness(store: Map<string, Record<string, unknown>> = new Map()) {
  type Doc = { definition: { kind: string; initial: () => unknown } };
  const kindOf = (doc: Doc) => doc.definition.kind;
  const harness = {
    snapshot: async (doc: Doc) => structuredClone(store.get(kindOf(doc))),
    commit: async (body: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map<string, Record<string, unknown>>();
      const open = (doc: Doc) => {
        if (!pending.has(kindOf(doc))) {
          const base = store.get(kindOf(doc)) ?? (doc.definition.initial() as Record<string, unknown>);
          pending.set(kindOf(doc), structuredClone(base) as Record<string, unknown>);
        }
        return pending.get(kindOf(doc)) as Record<string, unknown>;
      };
      const result = await body({ doc: async (doc: never) => open(doc) });
      for (const [kind, doc] of pending) store.set(kind, doc);
      return result;
    },
  };
  return { harness: harness as never, store };
}

test("a redelivered message is refused, and the refusal survives a restart", async () => {
  const { harness, store } = fakeHarness();
  assert.equal(await firstDelivery(harness, context, "om_1", 1_000), true, "the first delivery starts a turn");
  assert.equal(await firstDelivery(harness, context, "om_1", 2_000), false, "the same id must not start another");

  // A restart: same sqlite, brand-new process. The old in-memory set came up empty here.
  const restarted = fakeHarness(store);
  assert.equal(await firstDelivery(restarted.harness, context, "om_1", 3_000), false, "still a duplicate after a restart");
  assert.equal(await firstDelivery(restarted.harness, context, "om_2", 3_001), true, "a new message is not");
});

test("the record belongs to the message id, not to the chat", async () => {
  const { harness } = fakeHarness();
  assert.equal(await firstDelivery(harness, context, "om_a", 1_000), true);
  assert.equal(await firstDelivery(harness, context, "om_b", 1_001), true);
  assert.equal(await seenCount(harness, context, 1_002), 2);
});

test("an id older than the window no longer blocks anything", async () => {
  const { harness } = fakeHarness();
  assert.equal(await firstDelivery(harness, context, "om_old", 1_000), true);
  const later = 1_000 + SEEN_WINDOW_MS + MINUTE;
  // Feishu does not reuse ids; this only proves the document prunes instead of growing forever.
  assert.equal(await firstDelivery(harness, context, "om_old", later), true);
  assert.equal(await seenCount(harness, context, later), 1, "the aged-out copy was replaced, not duplicated");
});

test("a busy day stays bounded instead of growing without limit", async () => {
  const { harness, store } = fakeHarness();
  for (let index = 0; index < MAX_SEEN + 50; index += 1) {
    await firstDelivery(harness, context, `om_${index}`, 1_000 + index);
  }
  const doc = store.get(InboundSeen.definition.kind) as { seen: { id: string }[] };
  assert.equal(doc.seen.length, MAX_SEEN);
  assert.equal(doc.seen.at(-1)?.id, `om_${MAX_SEEN + 49}`, "the newest ids are the ones kept");
  assert.equal(await firstDelivery(harness, context, "om_0", 2_000 + MAX_SEEN), true, "the oldest were dropped");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimForDelivery,
  markCardDelivered,
  markCardPending,
  moveCard,
  noteCardAttempt,
  phaseOf,
  type PendingCard,
} from "../src/core/cards.ts";

/**
 * The card phase is the guard that stands between a finished turn and a second delivery of the same
 * answer: two boots after a restart both waited on one submission and both replied with it. Only the
 * process that moves `live → delivering` may post, and the one transition is what enforces it.
 */
type State = { cards: Record<string, PendingCard> };

/** Just enough harness for these transitions: one doc, commits applied in place. */
function fake(): { harness: never; state: State } {
  const state: State = { cards: {} };
  const harness = {
    commit: async (fn: (tx: { doc: (d: unknown) => Promise<State> }) => Promise<void>) => {
      assert.equal(typeof fn, "function");
      await fn({ doc: async () => state });
    },
    snapshot: async () => state,
  };
  return { harness: harness as never, state };
}

const context = {} as never;

async function seed(harness: never, requestId: string): Promise<void> {
  await markCardPending(harness, context, requestId, {
    cardId: "om_card",
    chatId: "oc_chat",
    conversationId: 7,
  });
}

test("a fresh card is live and carries no phase drift", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-1");
  assert.equal(phaseOf(state.cards["req-1"]), "live");
});

test("only one of two processes moves the card to delivering", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-2");
  const first = await moveCard(harness, context, "req-2", "live", "delivering", "recover:1");
  const second = await moveCard(harness, context, "req-2", "live", "delivering", "recover:2");
  assert.deepEqual(first, { moved: true, found: "live" });
  assert.deepEqual(second, { moved: false, found: "delivering" });
  assert.equal(state.cards["req-2"]?.claimedBy, "recover:1");
  assert.equal(phaseOf(state.cards["req-2"] as PendingCard), "delivering");
});

test("a record the live turn already cleared reports gone instead of a delivery", async () => {
  const { harness, state } = fake();
  const taken = await moveCard(harness, context, "req-3", "live", "delivering", "recover:1");
  assert.deepEqual(taken, { moved: false, found: "gone" });
  assert.deepEqual(state.cards, {});
});

test("a record written before phases existed counts as live", async () => {
  const { harness, state } = fake();
  state.cards["req-4"] = { cardId: "om_card", chatId: "oc_chat", conversationId: 7, at: Date.now() };
  assert.equal(phaseOf(state.cards["req-4"] as PendingCard), "live");
  const taken = await moveCard(harness, context, "req-4", "live", "delivering");
  assert.equal(taken.moved, true);
});

test("an unrelated transition leaves the card where it was", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-5");
  const wrong = await moveCard(harness, context, "req-5", "delivering", "live");
  assert.deepEqual(wrong, { moved: false, found: "live" });
  assert.equal(phaseOf(state.cards["req-5"] as PendingCard), "live");
  assert.equal(state.cards["req-5"]?.claimedBy, undefined);
});

test("a claim is exclusive to the boot that took it, so a second delivery stops", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-6");
  const first = await claimForDelivery(harness, context, "req-6", "boot-a");
  assert.deepEqual(first, { claimed: true, found: "live", attempts: 0 });
  const second = await claimForDelivery(harness, context, "req-6", "boot-a");
  assert.equal(second.claimed, false, "a second claim from the same boot must not deliver again");
  assert.equal(state.cards["req-6"]?.claimedBy, "boot-a");
  assert.equal(state.cards["req-6"]?.attempts, undefined);
});

test("a later boot takes over a delivering card left behind by a crash", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-7");
  await noteCardAttempt(harness, context, "req-7");
  await claimForDelivery(harness, context, "req-7", "boot-a");
  const taken = await claimForDelivery(harness, context, "req-7", "boot-b");
  assert.deepEqual(taken, { claimed: true, found: "delivering", attempts: 1 });
  assert.equal(state.cards["req-7"]?.claimedBy, "boot-b");
});

test("a delivered card cannot be claimed again by a later boot", async () => {
  const { harness, state } = fake();
  await seed(harness, "req-9");
  await claimForDelivery(harness, context, "req-9", "boot-a");
  await markCardDelivered(harness, context, "req-9", true);
  const later = await claimForDelivery(harness, context, "req-9", "boot-b");
  assert.equal(later.claimed, false);
  assert.equal(later.found, "delivered");
  assert.equal(state.cards["req-9"]?.phase, "delivered");
  assert.equal(state.cards["req-9"]?.answered, true);
});

test("marking an already-cleared card delivered is a no-op", async () => {
  const { harness, state } = fake();
  await markCardDelivered(harness, context, "req-10", true);
  assert.deepEqual(state.cards, {});
});

test("recovery attempts keep counting and cross the abandon limit", async () => {
  const { harness } = fake();
  await seed(harness, "req-8");
  assert.equal(await noteCardAttempt(harness, context, "req-8"), 1);
  assert.equal(await noteCardAttempt(harness, context, "req-8"), 2);
  assert.equal(await noteCardAttempt(harness, context, "req-8"), 3);
  const fourth = await noteCardAttempt(harness, context, "req-8");
  assert.ok(fourth > 3, `fourth attempt (${fourth}) must cross the abandon limit`);
});

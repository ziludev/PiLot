/**
 * Inbound dedupe: the same platform message must never start two turns — not even across a restart.
 *
 * Feishu redelivers an event when our side of the socket reconnects, and it redelivers whatever the
 * previous process was holding when it went down. The guard used to be a `Set` in memory, so every
 * restart emptied it and the message that arrived just before the restart could be answered twice
 * (2026-12-08: two restarts in one afternoon).
 *
 * The document is session-scoped, so the ids land in sqlite and survive the restart they exist for.
 * Checking and recording happen in one commit: two deliveries racing each other cannot both win.
 */
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { logError } from "../log.ts";

export type SeenMessage = { id: string; at: number };

export const InboundSeen = defineDoc<{ seen: SeenMessage[] }>({
  kind: "app.inbound-seen",
  version: 1,
  scope: "session",
  initial: () => ({ seen: [] }),
  checkpointWhen: () => false,
});

/** A day covers every redelivery Feishu does in practice; older ids are noise. */
export const SEEN_WINDOW_MS = 24 * 3_600_000;
/** A busy day fits; anything larger is a leak, not a record. */
export const MAX_SEEN = 2_000;

/**
 * True the first time this message id is seen, false on every redelivery. Old ids are pruned on the
 * way through, so the document keeps its own size without a timer.
 */
export async function firstDelivery(
  harness: Harness,
  context: Context,
  messageId: string,
  now = Date.now(),
): Promise<boolean> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(InboundSeen);
    const cutoff = now - SEEN_WINDOW_MS;
    const kept = doc.seen.filter((entry) => entry.at >= cutoff);
    const pruned = kept.length !== doc.seen.length;
    const known = kept.some((entry) => entry.id === messageId);
    if (known) {
      // Nothing new to record: only write when pruning actually changed the document.
      if (pruned) doc.seen = kept;
      return false;
    }
    kept.push({ id: messageId, at: now });
    doc.seen = kept.length > MAX_SEEN ? kept.slice(-MAX_SEEN) : kept;
    return true;
  }, context);
}

/** What the guard remembers right now, for `/health` and for tests that reload it. */
export async function seenCount(harness: Harness, context: Context, now = Date.now()): Promise<number> {
  const doc = await harness.snapshot(InboundSeen, context).catch((error: unknown) => {
    logError("inbound-dedupe", "could not snapshot seen messages", error);
    return undefined;
  });
  const cutoff = now - SEEN_WINDOW_MS;
  return (doc?.seen ?? []).filter((entry) => entry.at >= cutoff).length;
}

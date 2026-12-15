/**
 * Outbox: a message that cannot be delivered right now is kept, not dropped.
 *
 * Delivery fails for reasons that pass — the gateway restarts, a request times out, Feishu refuses
 * a body for a moment. Before this, the fallback chain in `deliverAnswer` ended at the log: the
 * answer existed only in `logs/agent.log`, and a routine's notice was simply gone. Holding the text
 * and retrying also keeps a chat in order: if one message is stuck, later ones for the same chat
 * wait behind it instead of arriving first.
 *
 * The document is session-scoped, so it lands in sqlite and a restart resumes the retries.
 */
import { createHash } from "node:crypto";

import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

export type OutboxButton = {
  label: string;
  value: JsonObject;
  type?: "primary" | "danger" | "default";
};

export type OutboxEntry = {
  id: string;
  chatId: string;
  /** Reply to this message when it is known; otherwise post into the chat. */
  replyTo?: string;
  thread?: boolean;
  /** When set, patch this existing card message instead of sending a new message. */
  patchCardId?: string;
  /** Card body, or plain text when `plain` is true. */
  text: string;
  plain: boolean;
  meta?: string;
  buttons?: OutboxButton[];
  header?: { title: string; template: "green" | "orange" | "grey" | "red" | "blue" };
  /** Held on purpose (chat in `observe` mode): not due, not blocking, waits for `/outbox flush`. */
  paused?: boolean;
  createdAt: number;
  attempts: number;
  nextAt: number;
  lastError?: string;
};

export type OutboxDoc = { entries: OutboxEntry[]; dead?: DeadEntry[] };

/** A message the fallback chain could not deliver: kept with why, so it can be replayed. */
export type DeadEntry = OutboxEntry & {
  diedAt: number;
  reason: "attempts" | "age" | "overflow";
};

export const Outbox = defineDoc<OutboxDoc>({
  kind: "app.outbox",
  version: 1,
  scope: "session",
  initial: () => ({ entries: [], dead: [] }),
  checkpointWhen: () => false,
});

/** Eight tries over a day, then the entry goes to the dead letters instead of being retried forever. */
const MAX_ATTEMPTS = 8;
const MAX_AGE_MS = 24 * 3_600_000;
/** Enough for a bad hour; a longer backlog than this is a bug, not a queue. */
const MAX_ENTRIES = 50;
/** Dead letters are a record, not a queue: keep the newest, drop the tail. */
const MAX_DEAD = 50;

/**
 * The idempotency key a held message carries to Feishu: the entry's own id, hashed to what the API
 * takes. Feishu posts at most one message per uuid within an hour, so a retry after a crash between
 * "Feishu accepted it" and "we heard it did" returns the first message instead of posting a second.
 */
export function sendKey(id: string): string {
  return createHash("sha256").update(id).digest("base64url").slice(0, 40);
}

/** Waiting gets longer after each failure: a gateway that is down will not be up in 15s. */
export function retryDelay(attempts: number): number {
  const steps = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
  return steps[Math.min(Math.max(0, attempts), steps.length - 1)]!;
}

export type HeldMessage = Omit<OutboxEntry, "id" | "createdAt" | "attempts" | "nextAt" | "lastError">;

/** Puts a message in line. Never throws: a full disk must not turn a failed send into a failed turn. */
export async function hold(harness: Harness, context: Context, message: HeldMessage): Promise<void> {
  const entry: OutboxEntry = {
    ...message,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    attempts: 0,
    nextAt: 0,
  };
  await harness.commit(async (tx) => {
    const doc = await tx.doc(Outbox);
    doc.entries.push(entry);
    if (doc.entries.length > MAX_ENTRIES) {
      const overflow = doc.entries.splice(0, doc.entries.length - MAX_ENTRIES);
      const dead = doc.dead ?? (doc.dead = []);
      for (const old of overflow) {
        dead.push({ ...old, diedAt: Date.now(), reason: "overflow" });
      }
      if (dead.length > MAX_DEAD) dead.splice(0, dead.length - MAX_DEAD);
    }
    return entry.id;
  }, context);
}

export type OutboxReport = {
  sent: number;
  /** Still waiting, or given up on. */
  left: number;
  /** Handed back to the caller because nothing could deliver it at all. */
  gaveUp: OutboxEntry[];
};

/**
 * One attempt per due entry, in arrival order per chat. A chat that fails keeps the rest of its
 * entries behind it — order matters more than throughput when the messages are answers.
 */
const activeDrains = new WeakMap<object, Promise<OutboxReport>>();

export function drain(
  harness: Harness,
  context: Context,
  send: (entry: OutboxEntry) => Promise<void>,
  now = Date.now(),
): Promise<OutboxReport> {
  // Single-flight per harness: the timer and `/outbox flush` used to run two drains at once
  // and send the same entry twice.
  const running = activeDrains.get(harness);
  if (running !== undefined) return running;
  const promise = drainOnce(harness, context, send, now).finally(() => {
    if (activeDrains.get(harness) === promise) activeDrains.delete(harness);
  });
  activeDrains.set(harness, promise);
  return promise;
}

async function drainOnce(
  harness: Harness,
  context: Context,
  send: (entry: OutboxEntry) => Promise<void>,
  now: number,
): Promise<OutboxReport> {
  const entries = await harness.commit(
    async (tx) => (await tx.doc(Outbox)).entries.map((entry) => ({ ...entry })),
    context,
  );
  if (entries.length === 0) return { sent: 0, left: 0, gaveUp: [] };

  const done = new Set<string>();
  const failed = new Map<string, string>();
  const blocked = new Set<string>();
  for (const entry of entries) {
    if (blocked.has(entry.chatId)) continue;
    // Paused entries are not late, they are held: they must not block the retries behind them.
    if (entry.paused === true) continue;
    if (entry.nextAt > now) {
      // Still cooling down: hold the queue behind it so a later message cannot overtake.
      blocked.add(entry.chatId);
      continue;
    }
    try {
      await send(entry);
      done.add(entry.id);
    } catch (error) {
      blocked.add(entry.chatId);
      failed.set(entry.id, (error as Error)?.message ?? String(error));
    }
  }

  const gaveUp: OutboxEntry[] = [];
  const left = await harness.commit(async (tx) => {
    // A commit can be retried; reset so gaveUp does not collect the same entry twice.
    gaveUp.length = 0;
    const doc = await tx.doc(Outbox);
    doc.entries = doc.entries.filter((entry) => {
      if (done.has(entry.id)) return false;
      const error = failed.get(entry.id);
      if (error === undefined) return true;
      // The delay is chosen before the count grows: the first failure waits 15s, not a minute.
      entry.nextAt = now + retryDelay(entry.attempts);
      entry.attempts += 1;
      entry.lastError = error;
      if (entry.attempts >= MAX_ATTEMPTS || now - entry.createdAt > MAX_AGE_MS) {
        gaveUp.push({ ...entry });
        // Old documents have no `dead` key; create it on the first loss rather than migrating.
        const dead = doc.dead ?? (doc.dead = []);
        dead.push({
          ...entry,
          diedAt: now,
          reason: entry.attempts >= MAX_ATTEMPTS ? "attempts" : "age",
        });
        if (dead.length > MAX_DEAD) dead.splice(0, dead.length - MAX_DEAD);
        return false;
      }
      return true;
    });
    return doc.entries.length;
  }, context);

  return { sent: done.size, left, gaveUp };
}

/** Lets everything `observe` held go out now. Returns how many were released. */
export async function releaseHeld(harness: Harness, context: Context): Promise<number> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(Outbox);
    let released = 0;
    for (const entry of doc.entries) {
      if (entry.paused !== true) continue;
      delete entry.paused;
      entry.nextAt = 0;
      released += 1;
    }
    return released;
  }, context);
}

/** What is waiting, for `/outbox` and for the health line. */
export async function pending(harness: Harness, context: Context): Promise<OutboxEntry[]> {
  const doc = await harness.snapshot(Outbox, context);
  return (doc?.entries ?? []).map((entry) => ({ ...entry }));
}

/**
 * What could not be delivered, newest last. Before this the only trace was one `logError` line, so a
 * lost answer had to be reconstructed from the log by hand — or was simply gone.
 */
export async function dead(harness: Harness, context: Context): Promise<DeadEntry[]> {
  const doc = await harness.snapshot(Outbox, context);
  return (doc?.dead ?? []).map((entry) => ({ ...entry }));
}

/**
 * Puts dead letters back in line. `id` omitted means all of them. The retry clock restarts, so a
 * message lost yesterday gets another day instead of dying on age again.
 */
export async function redrive(harness: Harness, context: Context, id?: string): Promise<number> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(Outbox);
    const deadLetters = doc.dead ?? [];
    const back = deadLetters.filter((entry) => id === undefined || entry.id === id);
    if (back.length === 0) return 0;
    doc.dead = deadLetters.filter((entry) => !back.includes(entry));
    for (const entry of back) {
      doc.entries.push({
        id: entry.id,
        chatId: entry.chatId,
        replyTo: entry.replyTo,
        thread: entry.thread,
        patchCardId: entry.patchCardId,
        text: entry.text,
        plain: entry.plain,
        meta: entry.meta,
        buttons: entry.buttons,
        header: entry.header,
        createdAt: Date.now(),
        attempts: 0,
        nextAt: 0,
      });
    }
    return back.length;
  }, context);
}

/** Throws dead letters away for good. `id` omitted means all of them. */
export async function discard(harness: Harness, context: Context, id?: string): Promise<number> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(Outbox);
    const before = doc.dead ?? [];
    doc.dead = before.filter((entry) => id !== undefined && entry.id !== id);
    return before.length - doc.dead.length;
  }, context);
}

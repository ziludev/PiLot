import { log } from "../log.ts";
import type { IncomingMessage, ParsedContent } from "./parsing.ts";

/** Long enough for a second line to land, short enough that nobody sits waiting on it. */
export const BURST_MS = 1_200;

export type BurstItem = {
  message: NonNullable<IncomingMessage["message"]>;
  parsed: ParsedContent;
  senderId: string;
  isOwner?: boolean;
};

export const bursts = new Map<number, BurstItem[]>();

/**
 * Two messages typed a few seconds apart are one thought: "看看 X", then "顺便查 Y". Each one
 * starting its own turn pays the system prompt twice, runs two cards for one answer, and the second
 * turn reads a transcript the first one just wrote. So the first message holds for a moment and
 * takes whatever arrived meanwhile.
 *
 * Returns the batch for the first message of a burst; `undefined` means this message was folded
 * into a batch that is already waiting, and the caller should stop where it is.
 */
export async function collectBurst(
  conversationId: number,
  item: BurstItem,
  windowMs = BURST_MS,
): Promise<BurstItem[] | undefined> {
  const live = bursts.get(conversationId);
  if (live !== undefined) {
    live.push(item);
    log("feishu", "message folded into the burst in flight", { conversationId, size: live.length });
    return undefined;
  }
  const batch = [item];
  bursts.set(conversationId, batch);
  await new Promise((resolve) => setTimeout(resolve, windowMs));
  bursts.delete(conversationId);
  return batch;
}

/** What `buildUserContent` hands the model: one string, or text/image parts. */
export type UserContent = string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;

/**
 * Mark every message of a burst: two unrelated questions run together read as one rambling
 * request, and the answer then only covers the last one.
 */
export function mergeUserContent(items: UserContent[]): UserContent {
  if (items.length === 1) return items[0]!;
  const out: Exclude<UserContent, string> = [];
  items.forEach((item, index) => {
    out.push({ type: "text", text: `【第 ${index + 1} 条】` });
    if (typeof item === "string") out.push({ type: "text", text: item });
    else out.push(...item);
  });
  return out;
}

/**
 * Turns in one conversation share a working tree and a context window, so two at once would edit
 * the same files blind. Each turn waits for its predecessor; the card says it is waiting, because
 * silence looks like a lost message.
 */
export type QueueWaiter = { cancelled: boolean };
export const turnQueues = new Map<number, { tail: Promise<void>; waiting: QueueWaiter[] }>();

export type TurnSlot = {
  queued: boolean;
  wait: Promise<void>;
  done: () => void;
  /** True once the owner took this turn back out of the line before it started. */
  cancelled: () => boolean;
  /** Waits for the turn ahead and returns whether this slot may run or was cancelled in line. */
  acquire: () => Promise<{ status: "acquired" } | { status: "cancelled" }>;
};

export function enqueueTurn(conversationId: number): TurnSlot {
  const queue = turnQueues.get(conversationId);
  const previous = queue?.tail;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = (previous ?? Promise.resolve()).then(() => current);
  const own: QueueWaiter = { cancelled: false };
  const waiting = queue?.waiting ?? [];
  if (queue === undefined) turnQueues.set(conversationId, { tail, waiting });
  else queue.tail = tail;
  // Only a turn that sits behind someone can be taken out of the line; the running one is stopped
  // the other way (the conversation's abort).
  if (previous !== undefined) waiting.push(own);
  void tail.then(() => {
    const index = waiting.indexOf(own);
    if (index >= 0) waiting.splice(index, 1);
    const live = turnQueues.get(conversationId);
    if (live !== undefined && live.tail === tail) turnQueues.delete(conversationId);
  });
  const wait = previous ?? Promise.resolve();
  // `done` must run even when the turn throws, or every later message in this chat waits forever.
  return {
    queued: previous !== undefined,
    wait,
    done: release,
    cancelled: () => own.cancelled,
    acquire: async () => {
      await wait;
      return own.cancelled ? { status: "cancelled" } : { status: "acquired" };
    },
  };
}

/** Snapshot of in-memory burst and turn-queue counts for diagnostics and tests. */
export function pendingQueueStats(): { bursts: number; conversations: number; waiting: number } {
  let waiting = 0;
  for (const queue of turnQueues.values()) waiting += queue.waiting.length;
  return { bursts: bursts.size, conversations: turnQueues.size, waiting };
}

/** Tests-only helper to clear in-memory burst and queue maps. */
export function resetTurnQueues(): void {
  bursts.clear();
  turnQueues.clear();
}

/**
 * Takes every turn still waiting in this conversation out of the line, and leaves the running one
 * alone: a stop pressed while a message waits means "not this one", not "not the work". Aborting
 * the whole conversation instead killed the turn in front and then let the waiting one start — the
 * owner's stop landed on the wrong message.
 */
export function cancelQueuedTurns(conversationId: number): number {
  const queue = turnQueues.get(conversationId);
  if (queue === undefined) return 0;
  let cancelled = 0;
  for (const waiter of queue.waiting) {
    if (waiter.cancelled) continue;
    waiter.cancelled = true;
    cancelled += 1;
  }
  return cancelled;
}


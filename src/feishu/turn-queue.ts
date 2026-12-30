import { log } from "../log.ts";
import type { IncomingMessage, ParsedContent } from "./parsing.ts";
export {
  enqueueTurn,
  cancelQueuedTurns,
  mergeUserContent,
  turnQueues,
  type TurnSlot,
  type QueueWaiter,
  type UserContent,
} from "../core/turn-queue.ts";
import { pendingQueueStats as coreQueueStats, resetTurnQueues as resetCoreQueue } from "../core/turn-queue.ts";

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
 * Two messages typed a few seconds apart are one thought: "看看 X", then "顺便查 Y". The first
 * message holds for a moment and takes whatever arrived meanwhile.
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

/** Feishu diagnostics include its own burst batches alongside the shared queue counts. */
export function pendingQueueStats(): { bursts: number; conversations: number; waiting: number } {
  return { bursts: bursts.size, ...coreQueueStats() };
}

/** Tests-only helper to clear Feishu bursts and the shared turn queues. */
export function resetTurnQueues(): void {
  bursts.clear();
  resetCoreQueue();
}

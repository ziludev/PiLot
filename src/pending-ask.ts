/**
 * The question that made the bot ask the owner for access.
 *
 * A message that arrives in a chat we were never opened in is dropped, and all that is left is a
 * card to the owner («开放此会话?»). That card is the one moment we still hold what was being
 * asked — so hold it: when the owner opens the chat a minute later, the answer should arrive in
 * the chat instead of a second @. Keyed by chat, claimed once, and forgotten after a while: an
 * hour is long enough to answer a card and short enough that yesterday's question does not come
 * back out of nowhere.
 */

/** One dropped message, waiting for the owner to open its chat. */
export type PendingAsk<E> = {
  chatId: string;
  event: E;
  text: string;
  /** When the message arrived (epoch ms): what the expiry is measured from. */
  at: number;
};

/** Long enough to answer a card, short enough to be about the present. */
export const ASK_TTL_MS = 60 * 60_000;
/** A chat is one slot, so this only bounds how many unanswered cards can be out at once. */
export const ASK_LIMIT = 32;

export type PendingAsks<E> = {
  remember(chatId: string, event: E, text: string, at?: number): void;
  claim(chatId: string, at?: number): PendingAsk<E> | undefined;
  size(): number;
};

export function createPendingAsks<E>(
  { ttlMs = ASK_TTL_MS, limit = ASK_LIMIT }: { ttlMs?: number; limit?: number } = {},
): PendingAsks<E> {
  const kept = new Map<string, PendingAsk<E>>();
  return {
    remember(chatId, event, text, at = Date.now()) {
      if (chatId.length === 0) return;
      // Re-remembering a chat moves it to the back: the newest question is the one to answer.
      kept.delete(chatId);
      kept.set(chatId, { chatId, event, text, at });
      while (kept.size > limit) {
        const oldest = kept.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        kept.delete(oldest);
      }
    },
    claim(chatId, at = Date.now()) {
      const hit = kept.get(chatId);
      if (hit === undefined) return undefined;
      // Claiming removes it either way: one card, one answer — a second click says nothing new.
      kept.delete(chatId);
      return at - hit.at > ttlMs ? undefined : hit;
    },
    size() {
      return kept.size;
    },
  };
}

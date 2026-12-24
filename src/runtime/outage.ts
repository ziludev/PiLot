/**
 * Saying why the model produced nothing.
 *
 * A turn that ends without an answer says so on the card, and the reason was one word: `unanswered`.
 * That is true and useless — a quota that ran out, a provider at capacity and a dropped connection
 * all look the same, and only one of them is worth clicking 「继续」 for. The provider's own error is
 * still in the last assistant entry; this reads it back out and turns it into the same five causes
 * `availability.ts` uses while it waits.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";

import { causeOf, causeText } from "../core/availability.ts";
import { toConversationId } from "../ids.ts";

/** The error text of the newest assistant message, when that message failed. */
export function lastModelError(messages: readonly unknown[] | undefined): string | undefined {
  if (messages === undefined) return undefined;
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at];
    if (typeof message !== "object" || message === null) continue;
    const fields = message as Record<string, unknown>;
    if (fields["role"] !== "assistant") continue;
    const error = fields["errorMessage"];
    const text = typeof error === "string" ? error.trim() : "";
    if (text !== "") return text;
    // The newest assistant message answered: nothing failed here, so nothing to explain.
    return undefined;
  }
  return undefined;
}

/** One line for the card of a turn that produced no answer; `undefined` when nothing failed. */
export function failureLine(errorMessage: string | undefined): string | undefined {
  if (errorMessage === undefined || errorMessage.trim() === "") return undefined;
  return `模型这边出的问题：${causeText(causeOf(errorMessage))}。不是你的消息有问题，点「继续」会从这儿接着跑。`;
}

const ENTRIES = 6;

/** Read the newest entries of a conversation and explain the newest failed answer, if there is one. */
export async function failureLineOf(
  harness: Harness,
  conversationId: number,
  context: Context,
): Promise<string | undefined> {
  const conversation = await harness.conversation(toConversationId(conversationId), context).catch(() => undefined);
  if (conversation === undefined) return undefined;
  const page = await conversation
    .entries({ order: "descending" }, ENTRIES, undefined, context)
    .catch(() => undefined);
  if (page === undefined) return undefined;
  for (const entry of page.items) {
    const line = failureLine(lastModelError(entry.model));
    if (line !== undefined) return line;
  }
  return undefined;
}

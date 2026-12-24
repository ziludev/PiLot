import { GenerationTask, defineExtension, hook, section } from "@earendil-works/pi-durable";

import {
  GIVE_UP_MS,
  MINUTE,
  type Cause,
  backNote,
  causeOf,
  causeText,
  decide,
  namedWait,
  waitingLine,
} from "../core/availability.ts";
import { notify } from "../core/channel.ts";
import { log } from "../log.ts";
import { getRuntime } from "../runtime-ref.ts";

/**
 * The two things a retry owes the chat.
 *
 * `availability.ts` knows how long to wait and why; the harness does the waiting inside its own
 * generation task, where a retry is a committed checkpoint rather than a call we can wrap. So this
 * reads the attempts as they land (`afterResponse` fires on every terminal provider message,
 * failures included) and keeps the only state the wait has: how many attempts, since when, how much
 * waiting that adds up to.
 *
 * From that it says two things. While the wait is long enough to notice, one line to the chat — the
 * message is not lost, it is being retried, and why. When an answer finally lands, one line to the
 * chat and one note to the model (a prompt section for the next ten minutes), because a gap in the
 * transcript otherwise reads as 「用户没说话」 rather than 「我这边断了」.
 *
 * The numbers are projected from the same backoff table the harness uses, not measured: a failure
 * is announced the moment it implies a wait worth mentioning, rather than a minute later.
 */

/** After an outage, keep telling the model about the gap for this long — it is context, not news. */
export const NOTE_MS = 10 * MINUTE;

/** Once a notice went out, the next one waits for this much more waiting. */
export const AGAIN_MS = 5 * MINUTE;

export type Watch = {
  cause: Cause;
  since: number;
  /** Attempts folded in so far. */
  tries: number;
  /** Projected time spent waiting, from the same table the harness sleeps on. */
  waitedMs: number;
  /** `waitedMs` when the last notice went out; 0 before the first. */
  noticed: number;
};

const watches = new Map<string, Watch>();
const recovered = new Map<string, { cause: Cause; waitedMs: number; at: number }>();

function keyOf(conversationId: number): string {
  return String(conversationId);
}

/** Fold one failed attempt into the wait; `notice` is the line the chat gets, if any. */
export function failed(
  conversationId: number,
  errorText: string,
  now: number = Date.now(),
): { cause: Cause; waitedMs: number; notice?: string; giveUp?: boolean } {
  const key = keyOf(conversationId);
  const known = watches.get(key);
  const watch: Watch = known ?? { cause: "other", since: now, tries: 0, waitedMs: 0, noticed: 0 };
  watch.cause = causeOf(errorText);
  // A new outage starts a new count: the previous recovery note is history now.
  recovered.delete(key);
  const named = namedWait(errorText, now);
  // 「明天再来」就是等不到：不是再试八次，而是这次先收手，让卡片把原因说清楚。
  if (named !== undefined && named >= GIVE_UP_MS) {
    watches.delete(key);
    return { cause: watch.cause, waitedMs: watch.waitedMs, giveUp: true };
  }
  const decision = decide({ since: watch.since, tries: watch.tries, costly: 0 }, named, now);
  if (decision.kind === "giveUp") {
    watches.delete(key);
    return { cause: watch.cause, waitedMs: watch.waitedMs, giveUp: true };
  }
  watch.waitedMs += decision.ms;
  watch.tries += 1;
  watches.set(key, watch);
  const first = watch.noticed === 0 && watch.waitedMs >= MINUTE;
  const again = watch.noticed !== 0 && watch.waitedMs - watch.noticed >= AGAIN_MS;
  if (!first && !again) return { cause: watch.cause, waitedMs: watch.waitedMs };
  watch.noticed = watch.waitedMs;
  return { cause: watch.cause, waitedMs: watch.waitedMs, notice: waitingLine(watch.cause, watch.waitedMs) };
}

/** An answer landed: close the wait, and say what it cost — `undefined` when it cost nothing worth saying. */
export function answered(
  conversationId: number,
  now: number = Date.now(),
): { line: string; note: string } | undefined {
  const key = keyOf(conversationId);
  const watch = watches.get(key);
  watches.delete(key);
  if (watch === undefined || watch.waitedMs < MINUTE) return undefined;
  recovered.set(key, { cause: watch.cause, waitedMs: watch.waitedMs, at: now });
  const minutes = Math.max(1, Math.round(watch.waitedMs / MINUTE));
  return {
    line: `✅ 模型恢复了（刚才 ${String(minutes)} 分钟没答上：${causeText(watch.cause)}）。手头这条接着处理。`,
    note: backNote(watch.cause, watch.waitedMs, now),
  };
}

/** What the model is told about a recent gap; `undefined` once it is old news. */
export function recent(conversationId: number, now: number = Date.now()): string | undefined {
  const key = keyOf(conversationId);
  const entry = recovered.get(key);
  if (entry === undefined) return undefined;
  if (now - entry.at > NOTE_MS) {
    recovered.delete(key);
    return undefined;
  }
  return backNote(entry.cause, entry.waitedMs, entry.at);
}

/** Forget a conversation's wait, for a run that ended without an answer (nothing recovered). */
export function forget(conversationId: number): void {
  watches.delete(keyOf(conversationId));
}

/** One block for ten minutes after a gap, so the next turn does not read silence as an unanswered user. */
const outageSection = section("outage", (input) => {
  return recent(Number(input.conversationId), Date.now()) ?? "";
});

async function say(conversationId: number, text: string): Promise<void> {
  const runtime = getRuntime();
  if (runtime === undefined) return;
  const surface = await runtime.surfaceOf(conversationId).catch(() => undefined);
  if (surface === undefined) return;
  await notify(surface, text).catch((error: unknown) => {
    log("retry-notice", "could not say it", { error: String(error) });
  });
}

export const retryNoticeExtension = defineExtension({
  name: "retry-notice",
  sections: [outageSection],
  hooks: [
    hook(GenerationTask, {
      afterResponse: async (
        message: { stopReason?: string; errorMessage?: string },
        api: { conversationId: number | string },
      ) => {
        const conversationId = Number(api.conversationId);
        if (message.stopReason === "error") {
          const result = failed(conversationId, message.errorMessage ?? "");
          log("retry-notice", "failed attempt", { cause: result.cause, waitedMs: result.waitedMs, giveUp: result.giveUp === true });
          if (result.notice !== undefined) await say(conversationId, result.notice);
          return;
        }
        const back = answered(conversationId);
        if (back !== undefined) await say(conversationId, back.line);
      },
    }),
  ],
});

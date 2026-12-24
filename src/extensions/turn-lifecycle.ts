import { defineExtension } from "@earendil-works/pi-durable";

/**
 * Per-turn bookkeeping is cleared once when a turn actually starts, so guard streaks, claims,
 * trails and agent bookkeeping cannot leak into the next turn or repeat on every LLM step.
 */
type TurnHook = (conversationId: number) => void;

const startHooks = new Set<TurnHook>();
const finallyHooks = new Set<TurnHook>();

export function onTurnStart(hookFn: TurnHook): void {
  startHooks.add(hookFn);
}

export function onTurnFinally(hookFn: TurnHook): void {
  finallyHooks.add(hookFn);
}

export function turnStarted(conversationId: number): void {
  for (const hookFn of startHooks) {
    try {
      hookFn(conversationId);
    } catch {
      // A cleanup hook must not prevent a turn from starting.
    }
  }
}

export function turnEnded(conversationId: number): void {
  for (const hookFn of finallyHooks) {
    try {
      hookFn(conversationId);
    } catch {
      // A cleanup hook must not prevent a turn from settling.
    }
  }
}

export const turnLifecycleExtension = defineExtension({
  name: "turn-lifecycle",
  hooks: [],
});

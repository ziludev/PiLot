/**
 * Per-turn bookkeeping is cleared once when a turn actually starts, so guard streaks, claims,
 * trails and agent bookkeeping cannot leak into the next turn or repeat on every LLM step.
 *
 * Lives in `core/` so both core modules and extensions share the bus without inverting layers.
 */
export type TurnHook = (conversationId: number) => void;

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
    } catch (error: unknown) {
      // A cleanup hook must not prevent a turn from starting.
      console.error("[turn-lifecycle] start hook failed", error);
    }
  }
}

export function turnEnded(conversationId: number): void {
  for (const hookFn of finallyHooks) {
    try {
      hookFn(conversationId);
    } catch (error: unknown) {
      // A cleanup hook must not prevent a turn from settling.
      console.error("[turn-lifecycle] finally hook failed", error);
    }
  }
}

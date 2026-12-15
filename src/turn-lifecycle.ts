import { defineExtension, hook, GenerationTask } from "@earendil-works/pi-durable";

/**
 * Per-turn bookkeeping is cleared once in beforeRequest for each task so guard streaks, claims,
 * trails and agent bookkeeping cannot leak into the next turn or repeat on every LLM step.
 */
type TurnHook = (conversationId: number) => void;

const startHooks = new Set<TurnHook>();
const finallyHooks = new Set<TurnHook>();
const activeTaskByConv = new Map<number, number>();

export function onTurnStart(hookFn: TurnHook): void {
  startHooks.add(hookFn);
}

export function onTurnFinally(hookFn: TurnHook): void {
  finallyHooks.add(hookFn);
}

export function turnStarted(conversationId: number, taskId?: number): void {
  if (taskId !== undefined && activeTaskByConv.get(conversationId) === taskId) return;
  if (taskId !== undefined) activeTaskByConv.set(conversationId, taskId);
  for (const hookFn of startHooks) {
    try {
      hookFn(conversationId);
    } catch {
      // A cleanup hook must not prevent a turn from starting.
    }
  }
}

export function turnEnded(conversationId: number): void {
  activeTaskByConv.delete(conversationId);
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
  hooks: [
    hook(GenerationTask, {
      beforeRequest: (_request, api) => {
        turnStarted(api.conversationId as unknown as number, api.taskId as unknown as number);
        return undefined;
      },
    }),
  ],
});

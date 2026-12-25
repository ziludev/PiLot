/**
 * Inbound handlers that are still running: a turn, plus the card delivery that follows it.
 *
 * A turn's submission is marked settled before its answer reaches the card, so `restart-later`
 * (which watches the submissions table for "idle") can fire in the middle of delivery. Closing the
 * harness under a handler makes the pending-card clear fail with "Session is closed", the record
 * stays at `delivering`, and the next boot posts the already-completed answer again — on 12-25
 * 10:43 and 14:54 both restarts produced a 「已完成（重启后补发）」 card for an answer that had
 * just landed. The shutdown waits on this count before closing the runtime.
 */
let active = 0;

/** Count a handler from start to finish; the returned function is idempotent. */
export function beginHandler(): () => void {
  active += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    active -= 1;
  };
}

export function activeHandlers(): number {
  return active;
}

export type HandlerDrain = { drained: boolean; waitedMs: number; pending: number };

/** Waits until every in-flight handler has returned, or the timeout closes. */
export async function drainHandlers(options: { timeoutMs: number; pollMs?: number }): Promise<HandlerDrain> {
  const started = Date.now();
  const pollMs = options.pollMs ?? 25;
  for (;;) {
    const pending = active;
    if (pending === 0) return { drained: true, waitedMs: Date.now() - started, pending: 0 };
    if (Date.now() - started >= options.timeoutMs) return { drained: false, waitedMs: Date.now() - started, pending };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

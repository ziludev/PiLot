/** Small state machines behind the Feishu bridge, kept free of I/O so they can be regression-tested. */

export type FeishuStatus = {
  ready: boolean;
  connectedAt: number;
  downSince: number;
  flaps: number;
  lastError?: string;
  lastErrorAt?: number;
};

export function markFeishuReady(status: FeishuStatus, now = Date.now()): void {
  if (!status.ready) status.connectedAt = now;
  status.ready = true;
  delete status.lastError;
  delete status.lastErrorAt;
}

export function markFeishuNotReady(status: FeishuStatus, error: string, now = Date.now()): void {
  if (status.ready) {
    status.flaps += 1;
    status.downSince = now;
  }
  status.ready = false;
  status.lastError = error;
  status.lastErrorAt = now;
}

export function markFeishuDisconnected(status: FeishuStatus, error: string, now = Date.now()): void {
  if (status.ready) status.downSince = now;
  status.ready = false;
  status.lastError = error;
  status.lastErrorAt = now;
}

export function createThreadReadGuard(ttlMs: number, now: () => number = Date.now) {
  let state: { state: "unknown" | "unsupported"; at: number } = { state: "unknown", at: 0 };
  return {
    blocked(): boolean {
      return state.state === "unsupported" && now() - state.at < ttlMs;
    },
    markUnsupported(): void {
      state = { state: "unsupported", at: now() };
    },
  };
}

export function createChatInfoCache<T>(options: {
  ttlMs: number;
  limit: number;
  now?: () => number;
  lookup: (chatId: string) => Promise<T | undefined>;
  store: (chatId: string, info: T) => Promise<void>;
}) {
  const now = options.now ?? Date.now;
  const known = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  async function remember(chatId: string): Promise<void> {
    const knownAt = known.get(chatId);
    if (knownAt !== undefined && now() - knownAt < options.ttlMs) return;
    const pending = inFlight.get(chatId);
    if (pending !== undefined) return pending;
    const task = (async () => {
      const info = await options.lookup(chatId);
      if (info === undefined) return;
      await options.store(chatId, info);
      known.delete(chatId);
      known.set(chatId, now());
      if (known.size > options.limit) {
        const oldest = known.keys().next().value;
        if (oldest !== undefined) known.delete(oldest);
      }
    })().finally(() => inFlight.delete(chatId));
    inFlight.set(chatId, task);
    return task;
  }
  return { remember, knownCount: () => known.size };
}

/** Run `run` once per key at a time; the key is released even when the run rejects. */
export function withKeyedOnce<T>(
  active: Set<string>,
  key: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  if (active.has(key)) return Promise.resolve(undefined);
  active.add(key);
  return run().finally(() => active.delete(key));
}

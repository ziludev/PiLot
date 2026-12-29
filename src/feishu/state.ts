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

/** Live card controls registered while a turn streams, keyed by conversationId. */
export type LiveCardEntry = {
  cardId: string;
  at: number;
  setStatus(text: string): void;
  clearStatus(): void;
};

/**
 * Shared mutable containers for one Feishu bridge instance.
 *
 * Centralising these here keeps invariants (id-checked live-card removal, FIFO eviction for
 * pending chat cards, guaranteed lock release on `runOnce`, and once-per-chat unknown-thread logs)
 * in one testable module instead of scattering raw Maps and Sets through `Feishu*Deps`.
 */
/** CardKit 2.0 streaming entity metadata associated with a sent Feishu message id. */
export type StreamingCardEntry = {
  cardId: string;
  sequence: number;
};

const MAX_STREAMING_CARDS = 200;
const CARDKIT_BACKOFF_MS = 60 * 60 * 1000;

export function createFeishuBridgeState(options: { pendingChatCardLimit?: number } = {}) {
  const pendingChatCardLimit = options.pendingChatCardLimit ?? 64;
  const activeLiveCards = new Map<number, LiveCardEntry>();
  const topicChats = new Map<string, boolean>();
  const unknownThreadLogged = new Set<string>();
  const continuing = new Set<string>();
  const pendingChatCards = new Map<string, string>();
  const streamingCards = new Map<string, StreamingCardEntry>();
  let cardkitBackoffUntil = 0;

  return {
    setActiveLiveCard(conversationId: number, entry: LiveCardEntry): void {
      activeLiveCards.set(conversationId, entry);
    },
    clearActiveLiveCard(conversationId: number, cardId: string): void {
      if (activeLiveCards.get(conversationId)?.cardId === cardId) activeLiveCards.delete(conversationId);
    },
    setActiveLiveCardStatus(conversationId: number, text: string): void {
      activeLiveCards.get(conversationId)?.setStatus(text);
    },
    clearActiveLiveCardStatus(conversationId: number): void {
      activeLiveCards.get(conversationId)?.clearStatus();
    },
    hasTopicChat(chatId: string): boolean {
      return topicChats.has(chatId);
    },
    isTopicChat(chatId: string): boolean {
      return topicChats.get(chatId) === true;
    },
    setTopicChat(chatId: string, topic: boolean): void {
      topicChats.set(chatId, topic);
      unknownThreadLogged.delete(chatId);
    },
    /** Returns true the first time a chat is logged as having an unknown topic flag (until known). */
    markUnknownThreadLogged(chatId: string): boolean {
      if (unknownThreadLogged.has(chatId)) return false;
      unknownThreadLogged.add(chatId);
      return true;
    },
    runOnce<T>(key: string, run: () => Promise<T>): Promise<T | undefined> {
      return withKeyedOnce(continuing, key, run);
    },
    rememberPendingChatCard(messageId: string, chatId: string): void {
      if (messageId.length === 0 || chatId.length === 0) return;
      pendingChatCards.delete(messageId);
      pendingChatCards.set(messageId, chatId);
      while (pendingChatCards.size > pendingChatCardLimit) {
        const oldest = pendingChatCards.keys().next().value;
        if (oldest === undefined) break;
        pendingChatCards.delete(oldest);
      }
    },
    getPendingChatCard(messageId: string): string | undefined {
      return pendingChatCards.get(messageId);
    },
    setStreamingCard(messageId: string, cardId: string, sequence = 1): void {
      if (messageId.length === 0 || cardId.length === 0) return;
      streamingCards.delete(messageId);
      streamingCards.set(messageId, { cardId, sequence });
      while (streamingCards.size > MAX_STREAMING_CARDS) {
        const oldest = streamingCards.keys().next().value;
        if (oldest === undefined) break;
        streamingCards.delete(oldest);
      }
    },
    getStreamingCard(messageId: string): StreamingCardEntry | undefined {
      return streamingCards.get(messageId);
    },
    nextStreamingSequence(messageId: string): { cardId: string; sequence: number } | undefined {
      const entry = streamingCards.get(messageId);
      if (entry === undefined) return undefined;
      entry.sequence += 1;
      return { cardId: entry.cardId, sequence: entry.sequence };
    },
    clearStreamingCard(messageId: string): void {
      streamingCards.delete(messageId);
    },
    cardkitAvailable(now = Date.now()): boolean {
      return now >= cardkitBackoffUntil;
    },
    markCardkitUnavailable(now = Date.now(), durationMs = CARDKIT_BACKOFF_MS): void {
      cardkitBackoffUntil = now + durationMs;
    },
  };
}

export type FeishuBridgeState = ReturnType<typeof createFeishuBridgeState>;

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

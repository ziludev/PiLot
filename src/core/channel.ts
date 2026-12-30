import { logError } from "../log.ts";
import { surfaceKind, type ChannelKind } from "./surface-id.ts";

/**
 * Outbound plumbing the extensions need but cannot own: sending a message to a surface
 * (Feishu chat, webhook session, ...), asking a human to approve a tool call, and starting a
 * turn. Channels register hooks here at boot; the CLI installs a stdout/stdin version.
 * Failures fail closed.
 */
type Notifier = (surfaceId: string, text: string) => Promise<void>;

let notifier: Notifier | undefined;

export type ChannelStatus = {
  kind: ChannelKind;
  enabled: boolean;
  ready: boolean;
  since: number;
  flaps: number;
  lastError?: string;
  lastErrorAt?: number;
  detail?: string;
};

export type ChannelHooks = {
  kind: ChannelKind;
  notify: Notifier;
  startTurn: TurnStarter;
  requestApproval: ApprovalDecider;
  status?: () => ChannelStatus;
  notifyOwner?: (text: string) => Promise<void>;
};

const channels = new Map<ChannelKind, ChannelHooks>();

export function registerChannel(hooks: ChannelHooks): void {
  channels.set(hooks.kind, hooks);
}

export function unregisterChannel(kind: ChannelKind): void {
  channels.delete(kind);
}

export function getChannel(kind: ChannelKind): ChannelHooks | undefined {
  return channels.get(kind);
}

export function listChannelStatuses(): ChannelStatus[] {
  const statuses: ChannelStatus[] = [];
  for (const hooks of channels.values()) {
    if (hooks.status !== undefined) statuses.push(hooks.status());
  }
  return statuses.sort((left, right) => left.kind.localeCompare(right.kind));
}

export async function notifyAllOwners(text: string): Promise<void> {
  for (const hooks of channels.values()) {
    if (hooks.notifyOwner === undefined) continue;
    await hooks.notifyOwner(text).catch((error: unknown) => {
      logError("channel", `could not notify ${hooks.kind} owner`, error);
    });
  }
}

export function setNotifier(next: Notifier | undefined): void {
  notifier = next;
}

export async function notify(surfaceId: string, text: string): Promise<void> {
  const kind = surfaceKind(surfaceId);
  if (kind !== "other") {
    const hooks = channels.get(kind);
    if (hooks !== undefined) return hooks.notify(surfaceId, text);
  }
  if (notifier !== undefined) {
    await notifier(surfaceId, text);
    return;
  }
  console.log(`[notify:${surfaceId}] ${text}`);
}

/**
 * Starts a turn in a chat as if a message had arrived — the routine timer's way of knocking.
 * `key` is the request id, and it must be stable across attempts so a retry dedupes instead of
 * running twice.
 */
type TurnStarter = (surfaceId: string, text: string, key: string) => Promise<boolean>;

let turnStarter: TurnStarter | undefined;

export function setTurnStarter(next: TurnStarter | undefined): void {
  turnStarter = next;
}

/**
 * True when a turn was actually started; false when there was nowhere to run it.
 */
export async function startTurn(surfaceId: string, text: string, key: string): Promise<boolean> {
  const kind = surfaceKind(surfaceId);
  if (kind !== "other") {
    const hooks = channels.get(kind);
    if (hooks !== undefined) return hooks.startTurn(surfaceId, text, key);
  }
  if (turnStarter === undefined) {
    console.log(`[turn:${surfaceId}] ${text}`);
    return false;
  }
  return turnStarter(surfaceId, text, key);
}

export type ApprovalRequest = {
  /** Tool call id; unique per call and used as the durable memo key. */
  callId: string;
  /** Conversation the blocked call belongs to, so the wait can be charted on its turn. */
  conversationId: number;
  /** Risk class, for a grant that covers the rest of the conversation. */
  grantKey?: string;
  tool: string;
  /** One-line summary of what the model is about to do. */
  summary: string;
  /** Why it needs a human. */
  reason: string;
  surfaceId: string;
  /** Human-readable chat/group title for approval DM context. */
  chatTitle?: string;
  timeoutMs: number;
};

export type ApprovalDecision =
  | { kind: "approved"; by: string; pick?: string }
  | { kind: "denied"; by: string }
  | { kind: "timeout" }
  | { kind: "shutdown" };

type ApprovalDecider = (request: ApprovalRequest) => Promise<ApprovalDecision>;

let decider: ApprovalDecider | undefined;

export function setApprovalDecider(next: ApprovalDecider | undefined): void {
  decider = next;
}

export async function requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
  const kind = surfaceKind(request.surfaceId);
  if (kind !== "other") {
    const hooks = channels.get(kind);
    if (hooks !== undefined) return hooks.requestApproval(request);
  }
  if (decider === undefined) {
    // No decider means no human to ask: deny rather than silently run a risky call.
    console.warn(`[approval] no decider configured, denying ${request.tool}`);
    return { kind: "denied", by: "no-decider" };
  }
  return decider(request);
}

/**
 * conversation -> surface map, kept in memory only. The durable copy lives in the
 * session document `app.chats`; this is the fast lookup the extensions use to answer
 * "where do I send this?" without touching storage in a hot path.
 * Bounded by FIFO eviction so a long-lived process never accumulates unbounded entries.
 */
export const MAX_SURFACE_CACHE = 2_000;
const convToSurface = new Map<number, string>();
const surfaceToLatestConv = new Map<string, number>();

export function rememberSurface(conversationId: number, surfaceId: string): void {
  const previousSurface = convToSurface.get(conversationId);
  if (previousSurface !== undefined && previousSurface !== surfaceId && surfaceToLatestConv.get(previousSurface) === conversationId) {
    surfaceToLatestConv.delete(previousSurface);
  }
  convToSurface.delete(conversationId);
  convToSurface.set(conversationId, surfaceId);
  while (convToSurface.size > MAX_SURFACE_CACHE) {
    const oldest = convToSurface.keys().next().value;
    if (oldest === undefined) break;
    const oldSurface = convToSurface.get(oldest);
    convToSurface.delete(oldest);
    if (oldSurface !== undefined && surfaceToLatestConv.get(oldSurface) === oldest) {
      surfaceToLatestConv.delete(oldSurface);
    }
  }
  const current = surfaceToLatestConv.get(surfaceId);
  // Conversation ids are monotonic; never regress a surface to an older conversation.
  if (current === undefined || conversationId >= current) {
    surfaceToLatestConv.delete(surfaceId);
    surfaceToLatestConv.set(surfaceId, conversationId);
  }
  while (surfaceToLatestConv.size > MAX_SURFACE_CACHE) {
    const oldestSurface = surfaceToLatestConv.keys().next().value;
    if (oldestSurface === undefined) break;
    surfaceToLatestConv.delete(oldestSurface);
  }
}

/** Reset callbacks and in-memory surface caches (tests and orderly shutdown). */
export function resetChannelState(): void {
  channels.clear();
  notifier = undefined;
  turnStarter = undefined;
  decider = undefined;
  surfaceResolver = undefined;
  convToSurface.clear();
  surfaceToLatestConv.clear();
}

export function surfaceForConversation(conversationId: number): string | undefined {
  return convToSurface.get(conversationId);
}

/** The conversation a surface last ran in, for callers that hold a chat id and need its ledger. */
export function conversationForSurface(surfaceId: string): number | undefined {
  return surfaceToLatestConv.get(surfaceId);
}

type SurfaceResolver = (conversationId: number) => Promise<string | undefined>;

let surfaceResolver: SurfaceResolver | undefined;

export function setSurfaceResolver(next: SurfaceResolver | undefined): void {
  surfaceResolver = next;
}

export async function resolveSurface(conversationId: number): Promise<string | undefined> {
  const cached = convToSurface.get(conversationId);
  if (cached !== undefined) return cached;
  if (surfaceResolver === undefined) return undefined;
  return await surfaceResolver(conversationId).catch((error: unknown) => {
    logError("channel", "could not resolve surface", error);
    return undefined;
  });
}

/** Seed the in-memory indexes from the durable app.chats mapping at boot. */
export function prewarmSurfaces(entries: Iterable<[surfaceId: string, conversationId: number]>): void {
  const sorted = [...entries].sort((a, b) => a[1] - b[1]);
  for (const [surfaceId, conversationId] of sorted) rememberSurface(conversationId, surfaceId);
}


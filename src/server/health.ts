import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { getFeishuStatus } from "../feishu/bridge.ts";
import { ChatsToken, type AgentRuntime } from "../runtime-types.ts";
import { logError } from "../log.ts";
import { buildHealth } from "./wire.ts";

/**
 * What the bridge says about itself, in the shape the desktop client watches it.
 *
 * The client shows this next to the workspace path, so that a bridge which dies
 * and comes back is something the user can see rather than guess at.
 *
 * Everything here is read defensively. A health check that throws is worse than
 * no health check: the client would report a dead agent while the agent is
 * fine, so a number that cannot be read comes back as zero.
 */
export type Health = {
  pid: number;
  /** ISO, so the client's clock is all it needs to work out an uptime. */
  startedAt: string;
  uptimeMs: number;
  version: string;
  /** Submissions waiting for a run, the same count `scripts/agentctl` prints. */
  queueDepth: number;
  /**
   * The same queue split by conversation. The client used to show the depth of
   * the whole bridge above whichever chat was open, which read as "this chat has
   * two waiting" when they were somewhere else: the rail badges the chat they
   * actually sit behind instead.
   */
  queued: Record<string, number>;
  /**
   * The conversations with a run in flight right now, by id. The rail draws a
   * spinner on those rows instead of making the owner open each chat to see
   * whether the agent is still working on it.
   */
  running: Record<string, true>;
  runningTurns: number;
  conversations: number;
  /**
   * Whether the bot can still hear and speak on Feishu, and how long it has been deaf. It lives in
   * the gateway now, so this is the bridge's read of that process, refreshed every 30s — the one
   * field that tells a silent bot apart from a quiet chat.
   */
  /**
   * The Feishu transport's own health, as the footer's second row draws it. `lastError`
   * is normalised to null so the key is always on the wire: the Go struct types it as a
   * string, and a missing key and an empty one look the same only because nothing checks.
   */
  feishu: {
    ready: boolean;
    /** Epoch ms of the last successful connect (or of process start). */
    since: number;
    /** Connect failures since start; a flapping link drops events while it is down. */
    flaps: number;
    lastError?: string | null;
    /** Epoch ms when `lastError` was recorded; a healthy link keeps the error as history. */
    lastErrorAt?: number | null;
    started: boolean;
    downMs: number;
  };
};

const here = dirname(fileURLToPath(import.meta.url));

/** The version the client shows in the tooltip: the one this bridge was built from. */
export function bridgeVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch (error: unknown) {
    // Cosmetic: an unreadable package.json should not make the bridge unhealthy.
    logError("http", "could not read bridge package.json version", error);
    return "unknown";
  }
}

export async function healthReport(
  runtime: AgentRuntime,
  context: Context,
  startedAt: number,
  now: number = Date.now(),
  shared?: {
    inspection?: Awaited<ReturnType<AgentRuntime["harness"]["inspect"]>>;
    chats?: { chats: Record<string, number> };
  },
): Promise<Health> {
  const inspection =
    shared?.inspection ??
    (await runtime.harness.inspect(context).catch((error: unknown) => {
      logError("http", "could not inspect harness for health", error);
      return undefined;
    }));
  const chats =
    shared?.chats ??
    ((await runtime.harness.snapshot(ChatsToken, context).catch((error: unknown) => {
      logError("http", "could not read chats snapshot for health", error);
      return undefined;
    })) as { chats: Record<string, number> } | undefined);
  // The shape itself is built in wire.ts, where the contract test can reach it
  // without a runtime: reading the numbers is all this function still does.
  return buildHealth({
    pid: process.pid,
    startedAt,
    now,
    version: bridgeVersion(),
    // `submissions` is "queued and placed submissions" — the queue itself, so the
    // depth needs no SQLite read of its own.
    submissions: inspection?.submissions ?? [],
    tasks: inspection?.tasks ?? [],
    // One surface can be counted twice only if two chats share a conversation,
    // which is how a thread and its parent look: count the conversations.
    conversations: new Set(Object.values(chats?.chats ?? {})).size,
    feishu: getFeishuStatus(),
  });
}

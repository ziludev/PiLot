import type { Health } from "./health.ts";
import type { Project } from "../runtime/projects.ts";
import type { StrayRow } from "../core/stray.ts";

/**
 * The shapes the desktop client decodes, and one builder per shape.
 *
 * The bridge and the Go client live in one repo but in two languages, and nothing
 * made a renamed field show up as a failure on both sides: the Go decoder had to
 * declare `chatType` by hand, and a bridge that started sending `chat_type` would
 * simply decode to the zero value. The builders exist so a test can hold the
 * payloads against `contract/fixtures/*.json`, which the Go side decodes strictly
 * — a field the bridge stops sending, or renames, turns into a red test on one
 * side or the other instead of a blank cell in the window.
 *
 * Two rules keep this file cheap to import:
 *  - type-only imports, so nothing here drags the bridge's runtime (config, feishu)
 *    into a test process;
 *  - no behaviour of its own: every builder is the literal that used to sit at the
 *    call site, with `undefined` normalised to `null` so that a key is always on
 *    the wire (a missing key and a null one are the same thing to the client, but
 *    only one of them is visible in a fixture diff).
 */

/** One conversation as the rail lists it: `GET /api/state`. */
export type WireSurface = {
  surfaceId: string;
  conversationId: number;
  kind: string;
  threadKey: string | null;
  threadParent: number | null;
  cost: number;
  tokens: number;
  title: string;
  archived: boolean;
  /** What Feishu calls the chat; empty/null when the bridge has never asked. */
  chatType: string | null;
  /** A 话题群, where every message is its own topic. */
  topic: boolean;
  projectId: string | null;
  /** How the newest assistant reply ended, when that was an error or an abort. */
  lastStop: string | null;
};

export type SurfaceInput = {
  surfaceId: string;
  conversationId: number;
  kind: string;
  threadKey?: string;
  threadParent?: number;
  cost: number;
  tokens: number;
  title: string;
  archived: boolean;
  chatType?: string;
  topic: boolean;
  projectId?: string;
  lastStop?: string;
};

export function buildSurface(input: SurfaceInput): WireSurface {
  return {
    surfaceId: input.surfaceId,
    conversationId: input.conversationId,
    kind: input.kind,
    threadKey: input.threadKey ?? null,
    threadParent: input.threadParent ?? null,
    cost: input.cost,
    tokens: input.tokens,
    title: input.title,
    archived: input.archived,
    chatType: input.chatType ?? null,
    topic: input.topic,
    projectId: input.projectId ?? null,
    lastStop: input.lastStop ?? null,
  };
}

/** One task as `GET /api/tasks` lists it: the full row, unlike the state projection. */
export type WireTask = {
  id: number;
  kind: string;
  conversationId: number;
  /** The chat that owns the work, when it was filed by one. */
  owner: number | null;
  background: boolean;
  state: string;
  until: number | null;
  title: string | null;
  startedAt: number | null;
  spend: WireTaskSpend | null;
};

export type WireTaskSpend = { cost: number; tokens: number };

export type TaskInput = {
  id: number;
  kind: string;
  conversationId: number;
  owner?: number;
  background: boolean;
  state: string;
  until?: number;
  title?: string;
  startedAt?: number;
  spend?: WireTaskSpend;
};

export function buildTask(input: TaskInput): WireTask {
  return {
    id: input.id,
    kind: input.kind,
    conversationId: input.conversationId,
    owner: input.owner ?? null,
    background: input.background,
    state: input.state,
    until: input.until ?? null,
    title: input.title ?? null,
    startedAt: input.startedAt ?? null,
    spend: input.spend ?? null,
  };
}

/** One transcript row: `GET /api/conversation` and the socket's baseline. */
export type WireEntry = {
  id: number;
  kind: string;
  /** A model ref the client only echoes; kept opaque on purpose. */
  model: unknown;
  /** Kind-specific payload; the client parses what it understands. */
  data: unknown;
};

export type EntryInput = { id: number; kind: string; model?: unknown; data?: unknown };

export function buildEntry(input: EntryInput): WireEntry {
  return {
    id: input.id,
    kind: input.kind,
    model: input.model ?? null,
    data: input.data ?? null,
  };
}

export function buildProject(record: Project): Project {
  return {
    id: record.id,
    name: record.name,
    path: record.path,
    builtin: record.builtin === true,
    createdAt: record.createdAt,
  };
}

/** One stray checkout: `GET /api/worktrees`. */
export type WireWorktree = {
  dir: string;
  conversationId: number | null;
  branch: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  merged: boolean;
  occupied: boolean;
};

export function buildStray(row: StrayRow): WireWorktree {
  return {
    dir: row.dir,
    conversationId: row.conversationId ?? null,
    branch: row.branch,
    ahead: row.ahead,
    behind: row.behind,
    dirty: row.dirty,
    merged: row.merged,
    occupied: row.occupied,
  };
}

/**
 * What `GET /api/health` takes: the numbers the bridge already read, so the shape
 * can be built without a runtime, a store or a clock.
 */
export type HealthInput = {
  pid: number;
  /** Epoch ms the bridge started; the client subtracts it from its own clock. */
  startedAt: number;
  now: number;
  version: string;
  /** Queued and placed submissions: the queue itself, in order. */
  submissions: ReadonlyArray<{ conversationId: unknown; status: string }>;
  /** The harness's tasks, of which the running ones are the turns in flight. */
  tasks: ReadonlyArray<{ state: { kind?: string }; record?: { conversationId?: unknown } }>;
  /** Distinct conversations behind the surfaces; a thread and its parent share one. */
  conversations: number;
  feishu: {
    ready: boolean;
    since: number;
    flaps: number;
    /** The most recent failure, kept after the link is healthy again. */
    lastError?: string | null;
    /** Epoch ms when `lastError` was recorded; null when nothing has failed since start. */
    lastErrorAt?: number | null;
    started: boolean;
    downMs: number;
  };
};

export function buildHealth(input: HealthInput): Health {
  const queued: Record<string, number> = {};
  for (const submission of input.submissions) {
    if (submission.status !== "queued") continue;
    const conversation = String(submission.conversationId);
    queued[conversation] = (queued[conversation] ?? 0) + 1;
  }
  const runningTasks = input.tasks.filter((task) => task.state.kind === "running");
  const running: Record<string, true> = {};
  for (const task of runningTasks) {
    const conversation = Number(task.record?.conversationId);
    if (Number.isFinite(conversation) && conversation > 0) running[String(conversation)] = true;
  }
  return {
    pid: input.pid,
    startedAt: new Date(input.startedAt).toISOString(),
    uptimeMs: Math.max(0, input.now - input.startedAt),
    version: input.version,
    queueDepth: input.submissions.length,
    queued,
    running,
    runningTurns: runningTasks.length,
    conversations: input.conversations,
    feishu: {
      ready: input.feishu.ready,
      since: input.feishu.since,
      flaps: input.feishu.flaps,
      lastError: input.feishu.lastError ?? null,
      lastErrorAt: input.feishu.lastErrorAt ?? null,
      started: input.feishu.started,
      downMs: input.feishu.downMs,
    },
  };
}

/**
 * How much of the prompt the provider served from its cache, summed over the models a session used.
 * A miss costs full prefill time as well as full input price, and nothing else in `/api/state` shows
 * it: the ledger carries `input` (uncached) and `cacheRead` separately, so the ratio has to be
 * derived. Read it right after a thinking-level change — the earlier, cheaper answer is only
 * cheaper if the prompt was already cached either way.
 */
export function cacheSummary(usage: {
  models?: Record<string, { input?: number; cacheRead?: number }>;
}): { promptTokens: number; cacheRead: number; hitRate: number } {
  let input = 0;
  let cacheRead = 0;
  for (const bucket of Object.values(usage.models ?? {})) {
    input += bucket.input ?? 0;
    cacheRead += bucket.cacheRead ?? 0;
  }
  const promptTokens = input + cacheRead;
  return { promptTokens, cacheRead, hitRate: promptTokens === 0 ? 0 : cacheRead / promptTokens };
}

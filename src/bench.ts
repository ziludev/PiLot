/**
 * What a turn costs, measured from the files that already exist.
 *
 * 798 tests say the code does what it says; none of them say whether a turn got slower or the card
 * started getting rate-limited. Both answers are sitting in `logs/agent.log` (turn start, card
 * created, final patch, settled) and `turns.jsonl` (rounds, calls, tools) — this module turns those
 * two into p50/p95, so a change to batching or to the card can be judged instead of argued about.
 *
 * Nothing here sends a request or touches the database: `durable bench` is safe to run while the
 * agent is working.
 */

export type Samples = {
  /** turn start -> card created: how long alex waits before anything appears. */
  toCard: number[];
  /** card created -> final patch: how long the card stays live. */
  toAnswer: number[];
  /** `settled.seconds`: the turn as the bridge measured it. */
  seconds: number[];
  /** Patch attempts the final write needed; >1 means Feishu pushed back. */
  attempts: number[];
  /** Lines saying 230020 (single-message frequency limit). */
  rateLimited: number;
  turns: number;
  cards: number;
};

export type LogLine = { at: Date; scope: string; message: string };

/** A card further than this from its turn start is not "slow to appear", it is a different turn. */
const MAX_CARD_GAP_MS = 5 * 60_000;

const LINE = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\] \[([^\]]+)\] (.*)$/;

/** One `[timestamp] [scope] message` line, or undefined for the continuation lines of a stack trace. */
export function parseLogLine(raw: string): LogLine | undefined {
  const match = LINE.exec(raw);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, scope, message] = match;
  const at = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return { at, scope: scope ?? "", message: message ?? "" };
}

function jsonOf(message: string, prefix: string): Record<string, unknown> | undefined {
  if (!message.startsWith(prefix)) return undefined;
  try {
    return JSON.parse(message.slice(prefix.length)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The four lines a turn leaves, paired.
 *
 * A card line carries no chat id, so it is attributed to the most recent turn start that has no card
 * yet. With `batched:1` a chat has one turn at a time, which is the case this reads; two chats
 * interleaving inside the same second is the one ordering it can get wrong, and the error is under a
 * second in a number reported in seconds.
 */
export function parseSamples(lines: readonly string[], since?: number): Samples {
  const samples: Samples = { toCard: [], toAnswer: [], seconds: [], attempts: [], rateLimited: 0, turns: 0, cards: 0 };
  const pending: Array<{ at: number }> = [];
  const cards = new Map<string, number>();
  for (const raw of lines) {
    const line = parseLogLine(raw);
    if (line === undefined) continue;
    const { message, at } = line;
    if (since !== undefined && at.getTime() < since) continue;
    if (message.includes("230020")) {
      samples.rateLimited += 1;
      continue;
    }
    if (message.startsWith("turn start ")) {
      samples.turns += 1;
      pending.push({ at: at.getTime() });
      continue;
    }
    if (message.startsWith("card created ")) {
      const cardId = message.slice("card created ".length).trim();
      samples.cards += 1;
      cards.set(cardId, at.getTime());
      // LIFO: the card belongs to the turn that just started. A turn that dies before its card
      // (member turn, too-long conversation) leaves an unmatched start behind, and pairing by FIFO
      // would charge the next card with that older start — the reason the first report said 13 minutes.
      const turn = pending.pop();
      if (turn !== undefined) {
        const gap = at.getTime() - turn.at;
        if (gap >= 0 && gap <= MAX_CARD_GAP_MS) samples.toCard.push(gap);
      }
      continue;
    }
    const patch = jsonOf(message, "final card patched ");
    if (patch !== undefined) {
      const cardId = String(patch.cardId ?? "");
      const created = cards.get(cardId);
      if (created !== undefined) samples.toAnswer.push(at.getTime() - created);
      const attempts = Number(patch.attempts ?? 1);
      if (Number.isFinite(attempts)) samples.attempts.push(attempts);
      continue;
    }
    const settled = jsonOf(message, "settled ");
    if (settled !== undefined) {
      const seconds = Number(settled.seconds);
      if (Number.isFinite(seconds)) samples.seconds.push(seconds);
    }
  }
  return samples;
}

export type Workload = {
  rows: number;
  rounds: number[];
  calls: number[];
  tools: Record<string, number>;
};

/** `turns.jsonl` as numbers: one row per finished run. */
export function parseWorkload(lines: readonly string[], since?: number): Workload {
  const workload: Workload = { rows: 0, rounds: [], calls: [], tools: {} };
  for (const raw of lines) {
    if (raw.trim() === "") continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (since !== undefined) {
      const at = Date.parse(String(row.at ?? ""));
      if (Number.isFinite(at) && at < since) continue;
    }
    workload.rows += 1;
    const rounds = Number(row.rounds);
    const calls = Number(row.calls);
    if (Number.isFinite(rounds)) workload.rounds.push(rounds);
    if (Number.isFinite(calls)) workload.calls.push(calls);
    for (const [tool, count] of Object.entries((row.tools ?? {}) as Record<string, unknown>)) {
      const value = Number(count);
      if (Number.isFinite(value)) workload.tools[tool] = (workload.tools[tool] ?? 0) + value;
    }
  }
  return workload;
}

/** Nearest-rank percentile: small n, no interpolation, and the number is one that actually happened. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}

export type Stat = { n: number; p50: number; p95: number };

export function stat(values: readonly number[]): Stat | undefined {
  const p50 = percentile(values, 50);
  const p95 = percentile(values, 95);
  if (p50 === undefined || p95 === undefined) return undefined;
  return { n: values.length, p50, p95 };
}

/** Milliseconds as a human would say them; the report is read, not parsed. */
export function humanMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function topTools(tools: Record<string, number>, limit = 5): Array<{ tool: string; calls: number }> {
  return Object.entries(tools)
    .map(([tool, calls]) => ({ tool, calls }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
    .slice(0, limit);
}

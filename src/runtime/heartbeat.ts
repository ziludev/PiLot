/**
 * A heartbeat, so "the process is alive" stops meaning "the bot works".
 *
 * launchd only restarts a job that exited. A wedged event loop — an infinite loop in code mode, a
 * synchronous tool chain — leaves the process running and the chat silent, and nothing notices until
 * a human does. This file is the cheap half of the answer: the agent says "still here" on a timer,
 * `agentctl watchdog` (a 60s launchd job) restarts it when the file goes stale, and doctor shows the
 * age so the same fact is visible without waiting for a restart.
 *
 * A file, not an HTTP endpoint: the thing that wedges is the event loop that would serve the request.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths } from "../paths.ts";
import { logError } from "../log.ts";

export const HEARTBEAT_FILE = join(paths.data, "heartbeat.json");

/** How often the agent says it is alive. The watchdog's threshold is an order of magnitude above. */
export const HEARTBEAT_MS = 10_000;

export type Beat = { pid: number; at: string; up: number };

export function beat(pid: number, at: Date, startedAt: number): Beat {
  return { pid, at: at.toISOString(), up: Math.max(0, Math.round((at.getTime() - startedAt) / 1000)) };
}

export function writeBeat(file: string, value: Beat): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value)}\n`);
}

/** Start beating; returns the stop function (tests, and a clean shutdown that wants the file gone). */
export function startHeartbeat(pid = process.pid, everyMs = HEARTBEAT_MS, file = HEARTBEAT_FILE): () => void {
  const startedAt = Date.now();
  const tick = (): void => {
    try {
      writeBeat(file, beat(pid, new Date(), startedAt));
    } catch (error) {
      // Losing the heartbeat must never cost the turn; the watchdog then sees a stale file and acts.
      logError("heartbeat", "could not write", error);
    }
  };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

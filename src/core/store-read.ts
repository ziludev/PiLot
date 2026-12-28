import { DatabaseSync } from "node:sqlite";
import { logError } from "../log.ts";

export type ReadOnlyDb = DatabaseSync;

/**
 * Single read-only boundary for direct SQLite queries against the durable store.
 *
 * Several status and activity views read tables maintained by pi-durable directly
 * until the upstream task graph API covers them. Centralizing connection setup,
 * teardown, and error logging here prevents each caller from opening ad-hoc
 * handles and silently swallowing schema or I/O failures.
 */
const loggedErrors = new Set<string>();
const MAX_LOGGED_KEYS = 200;

function logReadErrorOnce(tag: string, message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const key = `${tag}:${message}:${detail}`;
  if (loggedErrors.has(key)) return;
  if (loggedErrors.size >= MAX_LOGGED_KEYS) {
    const oldest = loggedErrors.values().next().value;
    if (oldest !== undefined) loggedErrors.delete(oldest);
  }
  loggedErrors.add(key);
  logError(tag, message, error);
}

/**
 * Opens `dbPath` read-only, runs `fn(db)`, always closes the handle, and returns
 * `fallback` on open or query failure while logging each distinct failure once.
 */
export function withReadOnlyDb<T>(
  dbPath: string,
  tag: string,
  fallback: T,
  fn: (db: DatabaseSync) => T,
): T {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error: unknown) {
    logReadErrorOnce(tag, "could not open store read-only", error);
    return fallback;
  }
  try {
    return fn(db);
  } catch (error: unknown) {
    logReadErrorOnce(tag, "could not query store read-only", error);
    return fallback;
  } finally {
    db.close();
  }
}

/** Parses JSON defensively and logs malformed rows once per tag. */
export function parseJsonSafe<T>(raw: string, tag: string, context: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch (error: unknown) {
    logReadErrorOnce(tag, context, error);
    return undefined;
  }
}

/** Clears deduped store-read log keys (for tests). */
export function resetStoreReadLog(): void {
  loggedErrors.clear();
}

import { statSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { logError } from "../log.ts";

export type ReadOnlyDb = DatabaseSync;

/**
 * Single read-only boundary for direct SQLite queries against the durable store.
 *
 * Uses a bounded pool of persistent read-only handles validated by `(inode, PRAGMA data_version)`
 * so repeated status/activity polls skip connection setup and re-running unchanged queries, while
 * immediately seeing external commits (including same-millisecond writes) and file replacements.
 */
const loggedErrors = new Set<string>();
const MAX_LOGGED_KEYS = 200;
const MAX_OPEN_DBS = 8;
const MAX_QUERY_CACHE = 256;

type PoolEntry = {
  db: DatabaseSync;
  ino: number;
  dataVersionStmt: StatementSync;
};

type CacheEntry = {
  stamp: string;
  value: unknown;
};

const pool = new Map<string, PoolEntry>();
const queryCache = new Map<string, CacheEntry>();

let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("beforeExit", closeReadOnlyDbs);
}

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

function closePoolEntry(dbPath: string, entry: PoolEntry): void {
  pool.delete(dbPath);
  for (const key of queryCache.keys()) {
    if (key.startsWith(`${dbPath}\0`)) queryCache.delete(key);
  }
  try {
    entry.db.close();
  } catch (error: unknown) {
    logReadErrorOnce("store-read", "could not close pooled handle", error);
  }
}

function getPooledDb(dbPath: string, tag: string): { entry: PoolEntry; stamp: string } | undefined {
  let ino: number;
  try {
    ino = statSync(dbPath).ino;
  } catch (error: unknown) {
    const existing = pool.get(dbPath);
    if (existing !== undefined) closePoolEntry(dbPath, existing);
    logReadErrorOnce(tag, "could not open store read-only", error);
    return undefined;
  }

  let entry = pool.get(dbPath);
  if (entry !== undefined && entry.ino !== ino) {
    closePoolEntry(dbPath, entry);
    entry = undefined;
  }

  if (entry === undefined) {
    ensureExitHook();
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;");
      const dataVersionStmt = db.prepare("PRAGMA data_version");
      entry = { db, ino, dataVersionStmt };
    } catch (error: unknown) {
      logReadErrorOnce(tag, "could not open store read-only", error);
      return undefined;
    }
    if (pool.size >= MAX_OPEN_DBS) {
      const oldestKey = pool.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = pool.get(oldestKey);
        if (oldest !== undefined) closePoolEntry(oldestKey, oldest);
      }
    }
    pool.set(dbPath, entry);
  } else {
    // Refresh insertion order for FIFO/LRU-style eviction.
    pool.delete(dbPath);
    pool.set(dbPath, entry);
  }

  try {
    const row = entry.dataVersionStmt.get() as { data_version?: number } | undefined;
    const version = row?.data_version ?? 0;
    return { entry, stamp: `${ino}:${version}` };
  } catch (error: unknown) {
    closePoolEntry(dbPath, entry);
    logReadErrorOnce(tag, "could not read store data_version", error);
    return undefined;
  }
}

/**
 * Runs `fn(db)` against a pooled read-only handle for `dbPath`, returning
 * `fallback` on open or query failure while logging each distinct failure once.
 */
export function withReadOnlyDb<T>(
  dbPath: string,
  tag: string,
  fallback: T,
  fn: (db: DatabaseSync) => T,
): T {
  const handle = getPooledDb(dbPath, tag);
  if (handle === undefined) return fallback;
  try {
    return fn(handle.entry.db);
  } catch (error: unknown) {
    closePoolEntry(dbPath, handle.entry);
    logReadErrorOnce(tag, "could not query store read-only", error);
    return fallback;
  }
}

/**
 * Runs `fn(db)` with a bounded query cache keyed by `(dbPath, cacheKey)` and invalidated
 * automatically whenever the database's `(inode, PRAGMA data_version)` changes.
 */
export function cachedReadOnlyQuery<T>(
  dbPath: string,
  tag: string,
  cacheKey: string,
  fallback: T,
  fn: (db: DatabaseSync) => T,
  clone?: (value: T) => T,
): T {
  const handle = getPooledDb(dbPath, tag);
  if (handle === undefined) return fallback;
  const fullKey = `${dbPath}\0${cacheKey}`;
  const hit = queryCache.get(fullKey);
  if (hit !== undefined && hit.stamp === handle.stamp) {
    queryCache.delete(fullKey);
    queryCache.set(fullKey, hit);
    return clone ? clone(hit.value as T) : (hit.value as T);
  }
  try {
    const value = fn(handle.entry.db);
    if (queryCache.size >= MAX_QUERY_CACHE) {
      const oldest = queryCache.keys().next().value;
      if (oldest !== undefined) queryCache.delete(oldest);
    }
    queryCache.set(fullKey, { stamp: handle.stamp, value });
    return clone ? clone(value) : value;
  } catch (error: unknown) {
    closePoolEntry(dbPath, handle.entry);
    logReadErrorOnce(tag, "could not query store read-only", error);
    return fallback;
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

/** Closes all pooled read-only handles and clears cached query results. */
export function closeReadOnlyDbs(): void {
  for (const [dbPath, entry] of [...pool.entries()]) {
    closePoolEntry(dbPath, entry);
  }
  queryCache.clear();
}

/** Clears deduped store-read log keys and closes pooled handles (for tests). */
export function resetStoreReadLog(): void {
  closeReadOnlyDbs();
  loggedErrors.clear();
}

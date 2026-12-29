import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { cachedReadOnlyQuery, closeReadOnlyDbs, resetStoreReadLog } from "../src/core/store-read.ts";
import { liveFingerprint, type LiveSnapshot } from "../src/core/live.ts";
import { handleChatRoutes } from "../src/server/chat.ts";
import type { ServerRouteContext } from "../src/server/context.ts";
import { ChatsToken } from "../src/runtime-types.ts";
import { SurfaceMetaDoc } from "../src/core/surface-meta.ts";

function makeTempDb(): { dir: string; path: string; writer: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), "pilot-perf-"));
  const path = join(dir, "state.db");
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);");
  writer.prepare("INSERT INTO items (id, val) VALUES (1, 'alpha')").run();
  return { dir, path, writer };
}

test("cachedReadOnlyQuery hits cache, isolates clones, and invalidates on same-ms writes and inode swaps", () => {
  resetStoreReadLog();
  const { dir, path, writer } = makeTempDb();
  try {
    let executions = 0;
    const readVals = () =>
      cachedReadOnlyQuery<string[]>(
        path,
        "perf-test",
        "items",
        [],
        (db) => {
          executions += 1;
          const rows = db.prepare("SELECT val FROM items ORDER BY id").all() as Array<{ val: string }>;
          return rows.map((row) => row.val);
        },
        (rows) => [...rows],
      );

    const first = readVals();
    assert.deepEqual(first, ["alpha"]);
    assert.equal(executions, 1);

    // Mutating the returned array must not corrupt the cached value.
    first.push("mutated-by-caller");
    const second = readVals();
    assert.deepEqual(second, ["alpha"]);
    assert.equal(executions, 1, "cache hit must skip SQL execution");

    // External commit on another connection must bump PRAGMA data_version and invalidate immediately.
    writer.prepare("INSERT INTO items (id, val) VALUES (2, 'beta')").run();
    const third = readVals();
    assert.deepEqual(third, ["alpha", "beta"]);
    assert.equal(executions, 2, "external write must invalidate cached query");

    // Replacing the database file atomically (new inode) must reopen and return the new contents.
    const replacement = join(dir, "replacement.db");
    const otherWriter = new DatabaseSync(replacement);
    otherWriter.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, 'swapped');");
    otherWriter.close();
    writer.close();
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    renameSync(replacement, path);

    const fourth = readVals();
    assert.deepEqual(fourth, ["swapped"]);
    assert.equal(executions, 3, "inode replacement must reopen pooled handle and invalidate cache");

    // Missing file returns fallback cleanly without crashing.
    const missing = cachedReadOnlyQuery(join(dir, "nope.db"), "perf-test", "items", ["fallback"], () => ["real"]);
    assert.deepEqual(missing, ["fallback"]);
  } finally {
    closeReadOnlyDbs();
    try {
      writer.close();
    } catch {
      // already closed after inode replacement test
    }
    rmSync(dir, { recursive: true, force: true });
    resetStoreReadLog();
  }
});

test("liveFingerprint detects changes across all LiveSnapshot fields", () => {
  const base: LiveSnapshot = {
    text: "hello world",
    tools: ["bash"],
    callIds: ["c1"],
    activeTool: "bash",
    activity: "npm test",
    thinking: "checking state",
    turns: 2,
    busy: true,
  };
  const fp0 = liveFingerprint(base);
  assert.equal(fp0.key, liveFingerprint({ ...base }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, busy: false }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, turns: 3 }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, text: "hello world!" }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, thinking: "checking state!" }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, activeTool: "read" }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, activity: "go test" }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, tools: ["bash", "read"] }).key);
  assert.notEqual(fp0.key, liveFingerprint({ ...base, callIds: ["c1", "c2"] }).key);
});

test("hot-path benchmark: pooled cached SQLite and liveFingerprint outperform naive paths", () => {
  resetStoreReadLog();
  const { dir, path, writer } = makeTempDb();
  try {
    const iterations = 200;

    // Naive: open, query, close every call.
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const db = new DatabaseSync(path, { readOnly: true });
      db.prepare("SELECT val FROM items ORDER BY id").all();
      db.close();
    }
    const uncachedMs = performance.now() - t0;

    // Warm pooled cache once, then measure repeated polls.
    const read = () =>
      cachedReadOnlyQuery(path, "bench", "items", [], (db) =>
        db.prepare("SELECT val FROM items ORDER BY id").all() as Array<{ val: string }>,
      );
    read();
    const t1 = performance.now();
    for (let i = 0; i < iterations; i += 1) read();
    const cachedMs = performance.now() - t1;

    // 40KB live snapshot fingerprint vs JSON.stringify.
    const largeSnap: LiveSnapshot = {
      text: "x".repeat(20_000),
      thinking: "t".repeat(20_000),
      tools: ["bash", "read", "edit"],
      callIds: ["c1", "c2", "c3"],
      activeTool: "bash",
      activity: "running checks",
      turns: 12,
      busy: true,
    };
    const fpLoops = 5_000;
    const t2 = performance.now();
    for (let i = 0; i < fpLoops; i += 1) JSON.stringify(largeSnap);
    const stringifyMs = performance.now() - t2;

    const t3 = performance.now();
    for (let i = 0; i < fpLoops; i += 1) liveFingerprint(largeSnap);
    const fpMs = performance.now() - t3;

    console.log(
      `[perf] sqlite(${iterations}x): uncached=${uncachedMs.toFixed(2)}ms cached=${cachedMs.toFixed(2)}ms (${(uncachedMs / Math.max(0.001, cachedMs)).toFixed(1)}x faster)`,
    );
    console.log(
      `[perf] live40KB(${fpLoops}x): stringify=${stringifyMs.toFixed(2)}ms fingerprint=${fpMs.toFixed(2)}ms (${(stringifyMs / Math.max(0.001, fpMs)).toFixed(1)}x faster)`,
    );
    assert.ok(cachedMs < uncachedMs, `expected cached (${cachedMs}ms) faster than uncached (${uncachedMs}ms)`);
    assert.ok(fpMs < stringifyMs, `expected fingerprint (${fpMs}ms) faster than stringify (${stringifyMs}ms)`);
  } finally {
    closeReadOnlyDbs();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
    resetStoreReadLog();
  }
});

test("GET /api/snapshot runs inspect once and skips conversation reads for titled surfaces", async () => {
  let inspectCalls = 0;
  let conversationCalls = 0;
  const fakeRuntime = {
    harness: {
      inspect: async () => {
        inspectCalls += 1;
        return { tasks: [], submissions: [] };
      },
      usage: async () => ({}),
      snapshot: async (token: unknown) => {
        if (token === ChatsToken) return { chats: { "client:1": 101 } };
        if (token === SurfaceMetaDoc) return { surfaces: { "client:1": { title: "Existing Title" } } };
        return undefined;
      },
      conversation: async () => {
        conversationCalls += 1;
        return undefined;
      },
    },
    projects: async () => [],
    threads: async () => ({}),
  };

  let statusCode = 0;
  let body = "";
  const fakeRes = {
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: string) {
      if (chunk !== undefined) body += chunk;
    },
  };

  const ctx = {
    runtime: fakeRuntime,
    startedAt: Date.now() - 1000,
    context: {},
    req: { method: "GET" },
    res: fakeRes,
    url: new URL("http://127.0.0.1/api/snapshot"),
    path: "/api/snapshot",
    resolveConversation: async () => undefined,
    dirFor: async () => "",
    countTurns: async () => 0,
    usageOf: async () => ({ cost: 0, tokens: 0 }),
    latestAsk: async () => "",
  } as unknown as ServerRouteContext;

  const handled = await handleChatRoutes(ctx);
  assert.equal(handled, true);
  assert.equal(statusCode, 200);
  assert.equal(inspectCalls, 1, "snapshot must share a single harness.inspect() call");
  assert.equal(conversationCalls, 0, "titled surface must skip conversation/entries N+1 lookup");

  const payload = JSON.parse(body) as Record<string, unknown>;
  for (const key of ["state", "tasks", "approvals", "activeTools", "health", "outbox"]) {
    assert.ok(key in payload, `snapshot payload missing key ${key}`);
  }
  const surfaces = (payload["state"] as { surfaces: Array<{ title: string }> }).surfaces;
  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0]?.title, "Existing Title");
});

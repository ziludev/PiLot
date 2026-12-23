import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

/**
 * The Go client and the bridge are one repo in two languages, and no compiler sees
 * both: a route renamed in `src/server.ts` used to surface as a 404 in the window,
 * hours later, in a language the bridge's tests do not read.
 *
 * This is the cheap half of the guard: the bridge's routes are a plain if-chain of
 * string literals, so both sides can be compared as text. It catches the one drift
 * that matters most — a client calling an endpoint the bridge no longer serves.
 * Field-level drift is `tests/contract-shapes.test.ts` plus the Go fixture test.
 */

const root = resolve(import.meta.dirname, "..");

type Endpoint = { path: string; where: string };

/** `path === "/api/x"` and `path.startsWith("/api/x/")`, with the line they sit on. */
function bridgeRoutes(): Endpoint[] {
  const routes: Endpoint[] = [];
  const serverDir = join(root, "src", "server");
  const serverFiles = readdirSync(serverDir)
    .filter((name) => name.endsWith(".ts"))
    .sort();
  for (const name of serverFiles) {
    readFileSync(join(serverDir, name), "utf8")
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(/path\s*(?:===|\.startsWith\()\s*"(\/api\/[^"]*)"/g)) {
          routes.push({ path: match[1] ?? "", where: `src/server/${name}:${index + 1}` });
        }
      });
  }
  return routes;
}

/** Every static `/api/…` literal in the client, query string cut off. */
function clientCalls(): Endpoint[] {
  const dir = join(root, "client-go", "internal", "api");
  const calls: Endpoint[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".go"))) {
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .forEach((line, index) => {
        // `?` ends the path: `/api/conversation?id=2` is a call to `/api/conversation`.
        // Test files count too: a fake server that invents an endpoint hides the drift
        // it is supposed to catch.
        for (const match of line.matchAll(/"(\/api\/[^"?]*)"/g)) {
          calls.push({ path: match[1] ?? "", where: `${name}:${index + 1}` });
        }
      });
  }
  return calls;
}

/** A route ending in "/" is a prefix handler: `/api/hook/` serves every hook. */
function serves(routes: Endpoint[], path: string): boolean {
  return routes.some((route) => route.path === path || (route.path.endsWith("/") && path.startsWith(route.path)));
}

test("every endpoint the go client calls is one the bridge serves", () => {
  const routes = bridgeRoutes();
  const calls = clientCalls();
  // Sentinels: a regex that quietly stops matching would make every assertion below
  // pass on an empty set, which is the failure mode this whole file exists to avoid.
  assert.ok(routes.length >= 45, `read only ${routes.length} bridge routes: the scan is broken, not the contract`);
  assert.ok(calls.length >= 33, `read only ${calls.length} client calls: the scan is broken, not the contract`);
  const missing = calls.filter((call) => !serves(routes, call.path));
  assert.deepEqual(
    missing,
    [],
    "the client calls endpoints the bridge does not serve: rename them together, in src/server.ts and client-go/internal/api",
  );
});

test("routes nobody calls are reported, not failed", (t) => {
  const routes = bridgeRoutes();
  const calls = clientCalls();
  const unused = [...new Set(routes.map((route) => route.path))].filter(
    (path) => !calls.some((call) => call.path === path || (path.endsWith("/") && call.path.startsWith(path))),
  );
  // Not a failure: a route can exist for the next client, or for a tool this file
  // does not read. Printed so that a rename shows the old name still listed here.
  t.diagnostic(`${unused.length} bridge routes have no caller in client-go: ${unused.join(", ")}`);
  assert.ok(routes.length > 0);
});

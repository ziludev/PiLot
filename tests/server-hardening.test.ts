import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvalReason } from "../src/extensions/approval.ts";
import {
  allowedCorsOrigin,
  isAllowedHost,
  isAllowedWsOrigin,
  isBlockedCrossSite,
  resolveWorkspaceFile,
} from "../src/server/index.ts";

test("allowedCorsOrigin accepts loopback / WebView null origins and rejects external sites", () => {
  assert.equal(allowedCorsOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.equal(allowedCorsOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(allowedCorsOrigin("http://[::1]:5173"), "http://[::1]:5173");
  assert.equal(allowedCorsOrigin("null"), "null");
  // The packaged desktop client's page is served from mygo's own scheme.
  assert.equal(allowedCorsOrigin("mygo://localhost"), "mygo://localhost");
  assert.equal(allowedCorsOrigin("mygo://localhost:5173"), "mygo://localhost:5173");
  assert.equal(allowedCorsOrigin("mygo://evil.example"), undefined);
  assert.equal(allowedCorsOrigin("https://evil.example"), undefined);
  assert.equal(allowedCorsOrigin(undefined), undefined);
});

test("isAllowedHost blocks DNS rebinding and accepts loopback or configured hosts", () => {
  assert.equal(isAllowedHost("127.0.0.1:8787"), true);
  assert.equal(isAllowedHost("localhost:8787"), true);
  assert.equal(isAllowedHost("[::1]:8787"), true);
  assert.equal(isAllowedHost("evil.example"), false);
  assert.equal(isAllowedHost("evil.example:8787"), false);
  assert.equal(isAllowedHost("127.0.0.1.evil.example"), false);
  assert.equal(isAllowedHost(""), false);
  assert.equal(isAllowedHost(undefined), false);
  assert.equal(isAllowedHost("pilot.tailnet.ts.net:8787", ["pilot.tailnet.ts.net"]), true);
});

test("isBlockedCrossSite rejects cross-site web page requests while allowing native clients and share navigation", () => {
  assert.equal(isBlockedCrossSite({}, "POST"), false);
  assert.equal(isBlockedCrossSite({ "sec-fetch-site": "same-origin" }, "POST"), false);
  assert.equal(isBlockedCrossSite({ "sec-fetch-site": "none" }, "GET"), false);
  assert.equal(isBlockedCrossSite({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }, "POST"), true);
  assert.equal(isBlockedCrossSite({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }, "GET"), true);
  assert.equal(
    isBlockedCrossSite({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, "GET", {
      allowTopLevelNavigate: true,
    }),
    false,
  );
  assert.equal(
    isBlockedCrossSite({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, "POST", {
      allowTopLevelNavigate: true,
    }),
    true,
  );
});

test("isAllowedWsOrigin permits native clients and loopback/mygo origins, rejecting external web pages", () => {
  assert.equal(isAllowedWsOrigin(undefined), true);
  assert.equal(isAllowedWsOrigin("mygo://localhost"), true);
  assert.equal(isAllowedWsOrigin("http://127.0.0.1:8787"), true);
  assert.equal(isAllowedWsOrigin("https://evil.example"), false);
});

test("resolveWorkspaceFile allows normal files and blocks traversal or symlink escapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-srv-"));
  const root = join(dir, "repo");
  const outside = join(dir, "secret.txt");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub/ok.txt"), "hello");
  writeFileSync(outside, "TOP_SECRET");
  symlinkSync(outside, join(root, "leak.txt"));

  try {
    const ok = await resolveWorkspaceFile(root, "sub/ok.txt");
    assert.equal(ok.ok, true);

    const traversal = await resolveWorkspaceFile(root, "../secret.txt");
    assert.deepEqual(traversal, { ok: false, status: 400, error: "path outside workspace" });

    const escaped = await resolveWorkspaceFile(root, "leak.txt");
    assert.deepEqual(escaped, { ok: false, status: 400, error: "path outside workspace" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approvalReason allows writes inside bound project roots and asks outside all roots", () => {
  const roots = ["/tmp/workspace", "/tmp/project-repo"];
  assert.equal(approvalReason("write", { path: "/tmp/project-repo/.worktrees/conv-1/a.ts" }, roots), undefined);
  assert.equal(approvalReason("edit", { path: "/etc/hosts" }, roots)?.key, "write-outside");
});

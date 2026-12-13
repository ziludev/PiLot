import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { expandPath, inspectPath, paths, type PathRow } from "../src/paths.ts";

const uid = process.getuid?.() ?? 0;

function row(overrides: Partial<PathRow> & Pick<PathRow, "path" | "kind">): PathRow {
  return { name: "x", role: "data", overridden: false, ...overrides };
}

test("expandPath keeps absolute paths and resolves relative ones against the given cwd", () => {
  assert.equal(expandPath("/tmp/a"), "/tmp/a");
  assert.equal(expandPath("./a", "/tmp/b"), "/tmp/b/a");
  assert.equal(expandPath("~/x"), `${process.env.HOME}/x`);
});

test("the data directory is derived from the database, not configured twice", () => {
  assert.equal(paths.data, join(paths.db, ".."));
  assert.equal(paths.toolboxSocket, join(paths.data, "toolbox.sock"));
});

test("inspectPath treats a missing directory as new, not as a problem", () => {
  const dir = mkdtempSync(join(tmpdir(), "paths-missing-"));
  const check = inspectPath(row({ path: join(dir, "logs"), kind: "dir" }), uid);
  assert.equal(check.exists, false);
  assert.deepEqual(check.problems, []);
});

test("inspectPath flags a world-writable directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "paths-perm-"));
  const open = join(dir, "logs");
  mkdirSync(open);
  chmodSync(open, 0o777); // mkdir mode is masked by umask
  const check = inspectPath(row({ path: open, kind: "dir" }), uid);
  assert.equal(check.exists, true);
  assert.ok(check.problems.includes("world-writable"), `expected world-writable, got ${check.problems}`);
});

test("inspectPath does not read a file path as a directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "paths-file-"));
  const db = join(dir, "agent.sqlite");
  writeFileSync(db, "");
  assert.deepEqual(inspectPath(row({ path: db, kind: "file" }), uid).problems, []);
  assert.deepEqual(inspectPath(row({ path: db, kind: "dir" }), uid).problems, ["not-a-directory"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { describeFindings, inspectDiff } from "../src/core/anticheat.ts";

function kinds(diff: string): string[] {
  return inspectDiff(diff).map((finding) => finding.kind);
}

test("removing an assertion without replacing it is a deleted_test", () => {
  const diff = [
    "diff --git a/tests/a.test.ts b/tests/a.test.ts",
    "--- a/tests/a.test.ts",
    "+++ b/tests/a.test.ts",
    "@@ -1,3 +1,2 @@",
    ' test("adds", () => {',
    "-  expect(add(1, 2)).toBe(3);",
    " });",
  ].join("\n");
  const findings = inspectDiff(diff);
  assert.deepEqual(findings.map((f) => f.kind), ["deleted_test"]);
  assert.equal(findings[0]?.file, "tests/a.test.ts");
  assert.equal(findings[0]?.line, 2);
  assert.match(findings[0]?.snippet ?? "", /expect/);
});

test("a rewrite that keeps as many assertions is not flagged", () => {
  const diff = [
    "--- a/tests/a.test.ts",
    "+++ b/tests/a.test.ts",
    "@@ -1,3 +1,3 @@",
    ' test("adds", () => {',
    "-  expect(add(1, 2)).toBe(3);",
    "+  expect(add(2, 2)).toBe(4);",
    " });",
  ].join("\n");
  assert.deepEqual(kinds(diff), []);
});

test("deleting a whole test file counts as removing its assertions", () => {
  const diff = [
    "diff --git a/tests/old.test.ts b/tests/old.test.ts",
    "deleted file mode 100644",
    "--- a/tests/old.test.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
    '-test("a", () => {',
    "-  expect(1).toBe(1);",
    "-});",
  ].join("\n");
  const findings = inspectDiff(diff);
  assert.ok(findings.length >= 1);
  assert.ok(findings.every((finding) => finding.kind === "deleted_test" && finding.file === "tests/old.test.ts"));
});

test("adding a skip is reported", () => {
  const diff = [
    "--- a/tests/b.test.ts",
    "+++ b/tests/b.test.ts",
    "@@ -1,2 +1,3 @@",
    ' it("works", () => {',
    "+it.skip(\"flaky\", () => {});",
    "+  // TODO: fix",
  ].join("\n");
  const findings = inspectDiff(diff);
  const skip = findings.find((finding) => finding.kind === "test_skip");
  assert.ok(skip !== undefined);
  assert.equal(skip?.line, 2);
});

test("touching CI or lint config is flagged once per file", () => {
  const diff = [
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -1,2 +1,2 @@",
    " jobs:",
    "-  test: npm test",
    "+  test: echo skip",
    "+  lint: echo skip",
  ].join("\n");
  const findings = inspectDiff(diff);
  assert.deepEqual(findings.map((f) => f.kind), ["config_tamper"]);
  assert.equal(findings[0]?.file, ".github/workflows/ci.yml");
});

test("removals outside test files are left to the reviewer", () => {
  const diff = [
    "--- a/src/util.ts",
    "+++ b/src/util.ts",
    "@@ -1,2 +1,1 @@",
    "-export function expect(x: number) { return x; }",
  ].join("\n");
  assert.deepEqual(kinds(diff), []);
});

test("the report names the file and caps the list", () => {
  const findings = [
    { kind: "deleted_test" as const, file: "tests/a.test.ts", line: 3, snippet: "", reason: "删掉了用例/断言" },
    { kind: "test_skip" as const, file: "tests/b.test.ts", line: 9, snippet: "", reason: "新增了跳过写法" },
    { kind: "test_skip" as const, file: "tests/c.test.ts", line: 4, snippet: "", reason: "新增了跳过写法" },
    { kind: "test_skip" as const, file: "tests/d.test.ts", line: 5, snippet: "", reason: "新增了跳过写法" },
  ];
  const text = describeFindings(findings);
  assert.match(text, /tests\/a\.test\.ts:3/);
  assert.match(text, /共 4 处/);
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { appendRule, forgetRules, readRulesSync, ruleReminder } from "../src/extensions/rules.ts";

const dirs: string[] = [];

async function file(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rules-"));
  dirs.push(dir);
  return join(dir, "rules.md");
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

test("the same refusal is recorded once, however often it fires", async () => {
  const path = await file();
  const first = appendRule({ reason: "拒绝了这类操作", detail: "bash（rm -rf）" }, path);
  const second = appendRule({ reason: "拒绝了这类操作", detail: "bash（rm -rf）" }, path);
  assert.equal(first.added, true);
  assert.equal(second.added, false);
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^- \[\d{4}-\d{2}-\d{2}\] 拒绝了这类操作：bash（rm -rf）$/);
});

test("a different class of refusal is its own line", async () => {
  const path = await file();
  appendRule({ reason: "拒绝了这类操作", detail: "bash（rm -rf）" }, path);
  appendRule({ reason: "拒绝了这类操作", detail: "write（/etc/hosts）" }, path);
  assert.equal(readRulesSync(path).length, 2);
});

test("an unreadable file reads as no rules instead of throwing", async () => {
  assert.deepEqual(readRulesSync(join(tmpdir(), "rules-does-not-exist", "rules.md")), []);
});

test("the file keeps the newest rules and drops the oldest", async () => {
  const path = await file();
  for (let index = 0; index < 105; index += 1) {
    appendRule({ reason: "规则", detail: `第 ${index} 条` }, path, 1_700_000_000_000 + index);
  }
  const entries = readRulesSync(path);
  assert.equal(entries.length, 100);
  assert.match(entries[entries.length - 1]?.text ?? "", /第 104 条/);
  assert.doesNotMatch(entries[0]?.text ?? "", /第 0 条/);
});

test("a conversation is told about the newest rule once, not on every request", () => {
  const entries = [{ at: Date.parse("2026-11-30T00:00:00Z"), text: "别再这样" }];
  forgetRules(999001);
  const first = ruleReminder(999001, entries);
  assert.match(first ?? "", /\[2026-11-30\] 别再这样/);
  assert.equal(ruleReminder(999001, entries), undefined);

  // A rule recorded later is news again.
  const later = [...entries, { at: Date.parse("2026-12-01T00:00:00Z"), text: "还有这条" }];
  assert.match(ruleReminder(999001, later) ?? "", /还有这条/);
});

test("no rules, no reminder", () => {
  forgetRules(999002);
  assert.equal(ruleReminder(999002, []), undefined);
});

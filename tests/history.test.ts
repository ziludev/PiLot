import { strict as assert } from "node:assert";
import { test } from "node:test";

import { MAX_PAGES, formatHit, matches, pageChain } from "../src/extensions/history.ts";

test("a chat's transcript is the page chain, newest page first", () => {
  const doc = { "12": { from: 9 }, "9": { from: 4 }, "4": {} };
  assert.deepEqual(pageChain(doc, 12), [12, 9, 4]);
  assert.deepEqual(pageChain(doc, 4), [4]);
  assert.deepEqual(pageChain(undefined, 4), [4]);
  // A note that points at itself, or a cycle, must not walk forever.
  assert.deepEqual(pageChain({ "1": { from: 1 } }, 1), [1]);
  assert.deepEqual(pageChain({ "1": { from: 2 }, "2": { from: 1 } }, 1), [1, 2]);
});

test("the chain stops walking after eight pages", () => {
  const doc: Record<string, { from?: number }> = {};
  for (let id = 2; id <= 30; id += 1) doc[String(id)] = { from: id - 1 };
  assert.equal(pageChain(doc, 30).length, MAX_PAGES);
});

test("a query ignores case and elides nothing that matters", () => {
  assert.equal(matches("部署到 PROD 的单：RO-069a", "prod"), true);
  assert.equal(matches("部署到 PROD 的单：RO-069a", "ro-069a"), true);
  assert.equal(matches("部署到 PROD 的单", "测试"), false);
  assert.equal(matches("任意", ""), true);
});

test("a hit shows its page, how long ago, and the words around the query", () => {
  const now = Date.parse("2026-12-08T04:00:00Z");
  const line = formatHit(41, "user: 帮我把 RO-069a05425a 的工单状态改一下", now - 5 * 60_000, "RO-069a", now);
  assert.match(line, /^\[#41 5 分钟前\] /);
  assert.match(line, /RO-069a05425a/);
  // A long entry is cut around the query instead of from the top.
  const long = `${"前".repeat(300)}关键词${"后".repeat(300)}`;
  const cut = formatHit(1, long, undefined, "关键词", now);
  assert.ok(cut.includes("关键词"));
  assert.ok(cut.length < long.length);
  assert.match(cut, /^\[#1\] …/);
});

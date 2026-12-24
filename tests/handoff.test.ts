import { strict as assert } from "node:assert";
import { test } from "node:test";

import { MIN_TEXT, checkNote, renderHandoff, takeRequest } from "../src/extensions/handoff.ts";

test("a note has to say enough to be a handoff", () => {
  assert.ok(checkNote("做完了") !== undefined);
  assert.ok(checkNote("") !== undefined);
  const good = "迁移已合入 main；剩下 availability 与翻页两项；分支 feat/handoff，测试 760 全绿。";
  assert.ok(good.length >= MIN_TEXT);
  assert.equal(checkNote(good), undefined);
});

test("the page's block carries the note, when it came from, and what not to do", () => {
  const text = renderHandoff({ text: "迁移已合入 main，剩下两项。", at: Date.parse("2026-12-08T04:00:00Z"), from: 41 }, 3);
  assert.match(text, /迁移已合入 main/);
  assert.match(text, /会话 #41/);
  assert.match(text, /别重来一遍/);
  // A page nobody turned the page into has no "from" to name.
  assert.doesNotMatch(renderHandoff({ text: "x", at: 0 }), /会话 #/);
});

test("only a note that asked for a page turn opens one", () => {
  const doc = { byConversation: { "7": { text: "x", at: 1, requested: true }, "8": { text: "y", at: 1 } } };
  assert.equal(takeRequest(doc, 7)?.text, "x");
  assert.equal(takeRequest(doc, 8), undefined);
  assert.equal(takeRequest(doc, 9), undefined);
  assert.equal(takeRequest(undefined, 7), undefined);
});

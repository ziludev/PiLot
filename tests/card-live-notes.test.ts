import assert from "node:assert/strict";
import { test } from "node:test";

const notes = await import("../src/live-notes.ts");
const { renderLive } = await import("../src/feishu.ts");

// The reader's complaint this fixes: "配置已生效，但日志仍显示空，我核对一下" was on the card while it
// was being written and gone the moment the model called the next tool, because the body only ever
// holds the generation that is running.
test("a paragraph said between rounds becomes one card line", () => {
  const line = notes.liveNote("  **结论**：配置已生效，\n日志仍显示「空」，我核对一下 `nacos` 节点。  ");
  assert.equal(line, "结论：配置已生效， 日志仍显示「空」，我核对一下 nacos 节点。");
  assert.equal(line.includes("\n"), false);
});

test("a long paragraph is cut on a full stop, not mid-sentence", () => {
  const line = notes.liveNote(`${"我先核对一遍节点和发布记录。".repeat(12)}`);
  assert.ok(line.length <= notes.LIVE_NOTE_CHARS + 1, `too long: ${line.length}`);
  assert.match(line, /。…$/);
});

test("a code block is dropped instead of flattened into the line", () => {
  const line = notes.liveNote("先看一眼默认值。\n\n```java\nint gap = 5;\n```\n\n再决定要不要改。");
  assert.equal(line.includes("int gap"), false);
  assert.match(line, /先看一眼默认值。/);
  assert.match(line, /再决定要不要改。/);
});

test("a new generation turns the last paragraph into a note; a longer one does not", () => {
  const grown = notes.nextLiveNotes([], "配置已生效", "配置已生效，但日志显示空");
  assert.deepEqual(grown, [], "still the same generation: nothing has been said and finished");

  const replaced = notes.nextLiveNotes([], "配置已生效，但日志显示空", "我开始核对节点");
  assert.deepEqual(replaced, ["配置已生效，但日志显示空"]);

  const empty = notes.nextLiveNotes([], "我看一下", "");
  assert.deepEqual(empty, ["我看一下"], "a generation that vanished still said what it said");
});

test("the card keeps the tail: three notes, no repeats", () => {
  let kept: string[] = [];
  kept = notes.nextLiveNotes(kept, "第一段", "第二段开始");
  kept = notes.nextLiveNotes(kept, "第二段开始", "第三段开始");
  kept = notes.nextLiveNotes(kept, "第三段开始", "第四段开始");
  kept = notes.nextLiveNotes(kept, "第四段开始", "第五段开始");
  assert.deepEqual(kept, ["第二段开始", "第三段开始", "第四段开始"]);

  const repeat = notes.nextLiveNotes(["重复的话"], "重复的话", "新的一段");
  assert.deepEqual(repeat, ["重复的话"], "the same words a second time are not a second step");
});

test("notes sit above the round that is running, below the pipeline stage", () => {
  const live = { text: "正在写的这段", tools: ["bash"], busy: true };
  const trail = { rounds: [], since: Date.now(), key: "bash", label: "read", hint: "src/feishu.ts" };
  const out = renderLive(live as never, trail as never, ["▸ 按设计文档实现代码 · 2m 18s"], [
    "配置已生效，但日志仍显示空",
  ]);
  const stage = out.indexOf("▸ 按设计文档实现代码");
  const note = out.indexOf("配置已生效，但日志仍显示空");
  const step = out.indexOf("read");
  const answer = out.indexOf("正在写的这段");
  assert.ok(stage >= 0 && note >= 0 && step >= 0 && answer >= 0, `missing a line:\n${out}`);
  assert.ok(stage < note, `notes should follow the stage:\n${out}`);
  assert.ok(note < step, `notes are history, so they go above the running step:\n${out}`);
  assert.ok(step < answer, `the answer being written stays last:\n${out}`);
});

test("the final answer carries the notes above it", () => {
  assert.equal(notes.withLiveNotes(undefined, "答案"), "答案");
  assert.equal(notes.withLiveNotes([], "答案"), "答案");
  const body = notes.withLiveNotes(["先核对节点", "默认值都对"], "结论：不用改");
  assert.equal(body, "_· 先核对节点_\n_· 默认值都对_\n\n结论：不用改");
});

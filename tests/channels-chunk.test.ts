import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkTextByBytes, chunkTextByChars, truncateLabel } from "../src/channels/chunk.ts";

test("chunkTextByChars splits on the limit without breaking surrogate pairs", () => {
  assert.deepEqual(chunkTextByChars("abcdef", 2), ["ab", "cd", "ef"]);
  assert.deepEqual(chunkTextByChars("a😀b", 2), ["a", "😀", "b"]);
  assert.deepEqual(chunkTextByChars("", 5), [""]);
  assert.throws(() => chunkTextByChars("a", 0), /positive/);
});

test("chunkTextByBytes keeps multi-byte characters whole and within the byte cap", () => {
  const chunks = chunkTextByBytes("你好ab", 5);
  assert.deepEqual(chunks, ["你", "好ab"]);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk, "utf8") <= 5);
  assert.throws(() => chunkTextByBytes("你", 2), /exceeds/);
});

test("truncateLabel flattens whitespace and adds an ellipsis only when needed", () => {
  assert.equal(truncateLabel("  hello\n  world  ", 50), "hello world");
  assert.equal(truncateLabel("abcdef", 4), "abc…");
  assert.equal(truncateLabel("a", 1), "a");
  assert.equal(truncateLabel("ab", 1), "…");
});

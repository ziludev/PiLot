import assert from "node:assert/strict";
import { test } from "node:test";

import { memoryTools, addMemoryNote, deleteMemoryNote, ChatMemory, GlobalMemory, WorkMemory, MemoryTombstones, type Note } from "../src/extensions/memory.ts";
import { ChatPolicy } from "../src/core/access.ts";
import { claimClarify, clearPendingClarify, getPendingClarify, CLARIFY_CARD_TTL_MS, type Clarify } from "../src/extensions/clarify.ts";
import { openPage, answerPage, pendingPages, PAGE_TTL_MS } from "../src/extensions/pages.ts";
import { claimDone, peekDone, takeDone } from "../src/extensions/done.ts";
import { turnEnded, turnStarted } from "../src/extensions/turn-lifecycle.ts";

test("pending clarify survives turn end and clears on the next submitted message", () => {
  const id = 901;
  const clarify: Clarify = { question: "选哪个？", options: ["A", "B"], at: Date.now() };
  claimClarify(String(id), clarify);
  turnEnded(id);
  assert.deepEqual(getPendingClarify(id), clarify);
  assert.equal(getPendingClarify(id, Date.now() + CLARIFY_CARD_TTL_MS + 1), undefined, "stale clarify expires");
  claimClarify(String(id), clarify);
  clearPendingClarify(id);
  assert.equal(getPendingClarify(id), undefined);
});

test("pending pages expose metadata for one conversation without any answered value", () => {
  const a = openPage({ title: "登录", hint: "填验证码", kind: "code", conversationId: 71 }, 1_000);
  openPage({ title: "别的会话", hint: "x", kind: "password", conversationId: 72 }, 1_000);
  const listed = pendingPages(71, 2_000);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.token, a.token);
  assert.equal(listed[0]?.url.endsWith(`/p/${a.token}`), true);
  assert.equal("value" in (listed[0] as object), false);
  assert.equal(pendingPages(71, 1_000 + PAGE_TTL_MS + 1).length, 0, "expired pages are pruned");
  openPage({ title: "已填", hint: "x", kind: "code", conversationId: 73 }, 1_000);
  const b = pendingPages(73, 1_000)[0]!;
  answerPage(b.token, "123456", 1_000);
  assert.equal(pendingPages(73, 1_000).length, 0, "answered page is gone");
});

test("done claim is peekable without consuming the card verdict and clears on next turn", () => {
  const id = 902;
  claimDone(String(id), { met: true, why: "单测全绿", at: 10 });
  assert.equal(peekDone(id)?.met, true);
  assert.equal(takeDone(String(id))?.why, "单测全绿");
  assert.equal(peekDone(id)?.why, "单测全绿", "taking for the card leaves the peek cache");
  turnStarted(id);
  assert.equal(peekDone(id), undefined);
});

type Notes = { global: Note[]; chat: Record<number, Note[]>; work: Note[]; tombstones: string[] };

function fakeHarness(notes: Notes, policy?: { isolated?: boolean }) {
  const listOf = (doc: unknown, conv?: unknown): Note[] => {
    if (doc === GlobalMemory) return notes.global;
    if (doc === WorkMemory) return notes.work;
    if (doc === ChatMemory) {
      const key = Number(conv);
      notes.chat[key] ??= [];
      return notes.chat[key]!;
    }
    throw new Error("unexpected note doc");
  };
  return {
    snapshot: async (doc: unknown, first?: unknown) => {
      if (doc === ChatPolicy) return policy ?? {};
      if (doc === MemoryTombstones) return { texts: notes.tombstones };
      return { notes: doc === ChatMemory ? (notes.chat[Number(first)] ?? []) : listOf(doc) };
    },
    commit: async (body: (tx: { doc: (doc: unknown, conv?: unknown) => unknown }) => Promise<void>) => {
      await body({
        doc: (doc: unknown, conv?: unknown) => {
          if (doc === MemoryTombstones) return { texts: notes.tombstones };
          const arr = listOf(doc, conv);
          return {
            get notes() {
              return arr;
            },
            set notes(next: Note[]) {
              arr.splice(0, arr.length, ...next);
            },
          };
        },
      });
    },
  };
}

test("client memory add stamps source client and rejects duplicates", async () => {
  const notes: Notes = { global: [], chat: {}, work: [], tombstones: [] };
  const h = fakeHarness(notes);
  const first = await addMemoryNote(h as never, {} as never, 12, "global", "  先给结论  ");
  assert.equal(first.added, true);
  assert.equal(first.total, 1);
  assert.equal(notes.global[0]?.text, "先给结论");
  assert.equal(notes.global[0]?.source, "client");
  const dup = await addMemoryNote(h as never, {} as never, 12, "global", "先给结论");
  assert.equal(dup.added, false);
  assert.equal(notes.global.length, 1);
  const tooLong = await addMemoryNote(h as never, {} as never, 12, "global", "x".repeat(401));
  assert.match(tooLong.error ?? "", /400/);
});

test("client memory delete removes exact text and tombstones it", async () => {
  const notes: Notes = { global: [{ at: "2026-01-01T00:00:00.000Z", text: "保留" }, { at: "2026-01-01T00:00:00.000Z", text: "删掉" }], chat: {}, work: [], tombstones: [] };
  const h = fakeHarness(notes);
  const result = await deleteMemoryNote(h as never, {} as never, 12, "global", "删掉");
  assert.equal(result.removed, true);
  assert.equal(notes.global.length, 1);
  assert.equal(notes.global[0]?.text, "保留");
  assert.deepEqual(notes.tombstones, ["删掉"]);
});

test("client memory add in an isolated group forces chat scope", async () => {
  const notes: Notes = { global: [], chat: {}, work: [], tombstones: [] };
  const h = fakeHarness(notes, { isolated: true });
  const result = await addMemoryNote(h as never, {} as never, 12, "global", "群里的话");
  assert.equal(result.added, true);
  assert.equal(notes.global.length, 0);
  assert.equal(notes.chat[12]?.length, 1);
  assert.equal(notes.chat[12]?.[0]?.source, "client");
  assert.equal(memoryTools.some((tool) => tool.name === "remember"), true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { isNoteExpired, noteAgeTag, parseExpires, renderNotes, type Note } from "../src/extensions/memory.ts";

test("parseExpires supports relative durations and ISO/date strings", () => {
  const now = new Date("2026-12-01T10:00:00.000Z");
  assert.equal(parseExpires("7d", now), "2026-12-08T10:00:00.000Z");
  assert.equal(parseExpires("24h", now), "2026-12-02T10:00:00.000Z");
  assert.equal(parseExpires("2026-12-31", now), "2026-12-31T23:59:59.999Z");
  assert.equal(parseExpires("not-a-date", now), undefined);
});

test("renderNotes filters expired notes and annotates notes older than 2 days", () => {
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const notes: Note[] = [
    { at: "2026-12-09T12:00:00.000Z", text: "fresh note" },
    { at: "2026-12-05T12:00:00.000Z", text: "older note" },
    { at: "2026-12-01T12:00:00.000Z", text: "expired note", expires: "2026-12-08T00:00:00.000Z" },
  ];

  assert.equal(isNoteExpired(notes[2]!, nowMs), true);
  assert.equal(noteAgeTag(notes[0]!, nowMs), "");
  assert.equal(noteAgeTag(notes[1]!, nowMs), "（已记录 5 天）");

  const rendered = renderNotes(notes, 10, nowMs);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.includes("fresh note"));
  assert.ok(rendered.includes("older note（已记录 5 天）"));
  assert.ok(!rendered.includes("expired note"));
  assert.ok(rendered.includes("1 条记忆已过期未注入"));
});

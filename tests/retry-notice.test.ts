import { strict as assert } from "node:assert";
import { test } from "node:test";

import { MINUTE } from "../src/core/availability.ts";
import { AGAIN_MS, NOTE_MS, answered, failed, forget, recent } from "../src/extensions/retry-notice.ts";

const start = Date.UTC(2026, 11, 8, 2, 0, 0);

test("a first failure waits two seconds and says nothing", () => {
  const id = 11;
  const result = failed(id, "read ECONNRESET", start);
  assert.equal(result.notice, undefined);
  assert.equal(result.cause, "network");
  assert.ok(result.waitedMs < MINUTE);
  forget(id);
});

test("the wait is announced at a minute, then only after five more", () => {
  const id = 12;
  let now = start;
  const at: number[] = [];
  const lines: string[] = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const result = failed(id, "429 service overloaded", now);
    if (result.notice !== undefined) {
      at.push(result.waitedMs);
      lines.push(result.notice);
    }
    now += 1_000;
  }
  assert.ok(at.length >= 1, "never announced a wait past a minute");
  assert.ok((at[0] as number) >= MINUTE);
  for (let index = 1; index < at.length; index += 1) {
    assert.ok(
      (at[index] as number) - (at[index - 1] as number) >= AGAIN_MS,
      `notice ${String(index)} came too soon`,
    );
  }
  assert.match(lines[0] as string, /还在重试/);
  assert.match(lines[0] as string, /服务端过载/);
  forget(id);
});

test("a long wait is announced again after the quiet period", () => {
  const id = 13;
  let now = start;
  const notices: string[] = [];
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const result = failed(id, "insufficient_quota: 余额不足", now);
    if (result.notice !== undefined) notices.push(result.notice);
    now += 1_000;
  }
  assert.ok(notices.length >= 2, `only ${String(notices.length)} notice(s)`);
  assert.match(notices[0] ?? "", /额度|余额/);
  const first = recent(id);
  assert.equal(first, undefined, "still failing: no recovery note yet");
  forget(id);
});

test("a recovery says how long it took, on the card and to the model", () => {
  const id = 14;
  let now = start;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    failed(id, "529 overloaded", now);
    now += 1_000;
  }
  const back = answered(id, now);
  assert.ok(back !== undefined);
  assert.match(back.line, /恢复了/);
  assert.match(back.note, /不是用户没说话/);
  // Said once, then it is context for a while, then it is stale.
  assert.ok(recent(id, now) !== undefined);
  assert.equal(recent(id, now + NOTE_MS + 1), undefined);
  forget(id);
});

test("an outage shorter than a minute is not worth a recovery line", () => {
  const id = 15;
  failed(id, "timeout", start);
  assert.equal(answered(id, start + 3_000), undefined);
  assert.equal(recent(id, start + 3_000), undefined);
});

test("a fresh failure forgets the previous recovery note", () => {
  const id = 16;
  let now = start;
  for (let attempt = 0; attempt < 8; attempt += 1) failed(id, "overloaded", now);
  now += 60_000;
  assert.ok(answered(id, now) !== undefined);
  assert.ok(recent(id, now) !== undefined);
  failed(id, "overloaded", now + 1_000);
  assert.equal(recent(id, now + 1_000), undefined);
  forget(id);
});

test("a wait longer than the give-up window stops counting", () => {
  const id = 17;
  // A provider asking for the same thing twenty-five hours from now is over the line.
  const result = failed(id, "try again in 25h", start);
  assert.equal(result.giveUp, true);
  assert.equal(answered(id, start + 1_000), undefined, "a given-up wait is not a recovery");
  forget(id);
});

test("conversations do not share a wait", () => {
  const id = 18;
  const other = 19;
  for (let attempt = 0; attempt < 8; attempt += 1) failed(id, "overloaded", start);
  assert.equal(failed(other, "read ECONNRESET", start).notice, undefined);
  assert.ok(answered(id, start + 1_000) !== undefined);
  assert.equal(answered(other, start + 1_000), undefined);
  forget(id);
  forget(other);
  // The quiet period is per conversation too.
  assert.ok(AGAIN_MS > MINUTE);
});

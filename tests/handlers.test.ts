import assert from "node:assert/strict";
import test from "node:test";
import { activeHandlers, beginHandler, drainHandlers } from "../src/feishu/handlers.ts";

test("a handler counts until its finally runs, once", async () => {
  const before = activeHandlers();
  const end = beginHandler();
  assert.equal(activeHandlers(), before + 1);
  end();
  end();
  assert.equal(activeHandlers(), before);
});

test("drain resolves once the last in-flight handler returns", async () => {
  const end = beginHandler();
  const draining = drainHandlers({ timeoutMs: 2_000, pollMs: 5 });
  setTimeout(end, 30);
  const result = await draining;
  assert.equal(result.drained, true);
  assert.equal(result.pending, 0);
});

test("drain reports what is still open after the timeout", async () => {
  const end = beginHandler();
  try {
    const result = await drainHandlers({ timeoutMs: 30, pollMs: 5 });
    assert.equal(result.drained, false);
    assert.equal(result.pending, 1);
  } finally {
    end();
  }
});

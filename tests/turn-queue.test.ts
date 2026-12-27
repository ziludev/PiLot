import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelQueuedTurns,
  enqueueTurn,
  pendingQueueStats,
  resetTurnQueues,
} from "../src/feishu/turn-queue.ts";

test("enqueueTurn runs slots serially and acquire returns acquired status", async () => {
  resetTurnQueues();
  try {
    const order: string[] = [];
    const first = enqueueTurn(101);
    const second = enqueueTurn(101);

    assert.equal(first.queued, false);
    assert.equal(second.queued, true);
    assert.deepEqual(await first.acquire(), { status: "acquired" });
    order.push("first-start");

    const secondPromise = second.acquire().then((result) => {
      order.push(`second-${result.status}`);
      return result;
    });

    await Promise.resolve();
    assert.deepEqual(order, ["first-start"], "second slot must wait for first slot done()");

    first.done();
    assert.deepEqual(await secondPromise, { status: "acquired" });
    second.done();
  } finally {
    resetTurnQueues();
  }
});

test("cancelQueuedTurns cancels only waiting slots and acquire reports cancelled", async () => {
  resetTurnQueues();
  try {
    const running = enqueueTurn(202);
    const waiting1 = enqueueTurn(202);
    const waiting2 = enqueueTurn(202);

    assert.equal(pendingQueueStats().waiting, 2);
    assert.equal(cancelQueuedTurns(202), 2);
    assert.equal(running.cancelled(), false, "running turn must stay active");

    running.done();
    assert.deepEqual(await waiting1.acquire(), { status: "cancelled" });
    waiting1.done();
    assert.deepEqual(await waiting2.acquire(), { status: "cancelled" });
    waiting2.done();
  } finally {
    resetTurnQueues();
  }
});

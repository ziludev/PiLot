import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SURFACE_CACHE,
  conversationForSurface,
  rememberSurface,
  resetChannelState,
  surfaceForConversation,
} from "../src/core/channel.ts";
import {
  MAX_GRANT_CONVERSATIONS,
  hasGrant,
  loadGrants,
  resetGrantsCache,
} from "../src/core/grants.ts";
import { MAX_ALERT_KEYS, forgetAlerts, isFresh } from "../src/core/alerts.ts";
import {
  MAX_TRACKED_CONVERSATIONS,
  clearAllDecisions,
  noteDecision,
  takeDecisions,
} from "../src/core/decisions.ts";

test("channel surface cache evicts oldest entries and clears reverse index", () => {
  resetChannelState();
  try {
    for (let i = 1; i <= MAX_SURFACE_CACHE + 5; i += 1) {
      rememberSurface(i, `s-${i}`);
    }
    assert.equal(surfaceForConversation(1), undefined, "oldest conversation should be evicted");
    assert.equal(conversationForSurface("s-1"), undefined, "evicted surface reverse index should be removed");
    assert.equal(surfaceForConversation(MAX_SURFACE_CACHE + 5), `s-${MAX_SURFACE_CACHE + 5}`);
    assert.equal(conversationForSurface(`s-${MAX_SURFACE_CACHE + 5}`), MAX_SURFACE_CACHE + 5);
  } finally {
    resetChannelState();
  }
});

test("channel surface cache does not regress a surface to an older conversation id", () => {
  resetChannelState();
  try {
    rememberSurface(100, "s-1");
    assert.equal(conversationForSurface("s-1"), 100);
    rememberSurface(50, "s-1");
    assert.equal(conversationForSurface("s-1"), 100, "older conversation must not overwrite newer latest entry");
    assert.equal(surfaceForConversation(50), "s-1");
    rememberSurface(120, "s-1");
    assert.equal(conversationForSurface("s-1"), 120, "newer conversation should advance latest entry");
  } finally {
    resetChannelState();
  }
});

test("grants cache enforces FIFO bound and resetGrantsCache clears state", async () => {
  resetGrantsCache();
  try {
    const byConversation: Record<string, string[]> = {};
    for (let i = 1; i <= MAX_GRANT_CONVERSATIONS + 3; i += 1) {
      byConversation[String(i)] = ["write-outside"];
    }
    const fakeHarness = {
      snapshot: async () => ({ byConversation }),
    };
    await loadGrants(fakeHarness as never, {} as never);
    assert.equal(hasGrant(1, "write-outside"), false, "oldest grant conversation should be evicted");
    assert.equal(hasGrant(MAX_GRANT_CONVERSATIONS + 3, "write-outside"), true);
    resetGrantsCache();
    assert.equal(hasGrant(MAX_GRANT_CONVERSATIONS + 3, "write-outside"), false);
  } finally {
    resetGrantsCache();
  }
});

test("alerts dedupe window stays bounded under high key churn", () => {
  forgetAlerts();
  try {
    const now = 1_000_000;
    for (let i = 1; i <= MAX_ALERT_KEYS + 10; i += 1) {
      assert.equal(isFresh(`k-${i}`, now), true);
    }
    // Oldest keys were evicted so they are treated as fresh again.
    assert.equal(isFresh("k-1", now), true);
    // Most recent key is still suppressed within the window.
    assert.equal(isFresh(`k-${MAX_ALERT_KEYS + 10}`, now), false);
  } finally {
    forgetAlerts();
  }
});

test("decisions trail map enforces conversation bound and clearAllDecisions empties it", () => {
  clearAllDecisions();
  try {
    for (let i = 1; i <= MAX_TRACKED_CONVERSATIONS + 4; i += 1) {
      noteDecision(`c-${i}`, { kind: "stop", text: `note-${i}` }, 1_000);
    }
    assert.deepEqual(takeDecisions("c-1"), [], "oldest conversation trail should be evicted");
    assert.equal(takeDecisions(`c-${MAX_TRACKED_CONVERSATIONS + 4}`).length, 1);
    noteDecision("stay", { kind: "approval", text: "ok" }, 1_000);
    clearAllDecisions();
    assert.deepEqual(takeDecisions("stay"), []);
  } finally {
    clearAllDecisions();
  }
});

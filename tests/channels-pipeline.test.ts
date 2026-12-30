import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { chatAccess, setChatLevel } from "../src/core/access.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { surfaceMeta } from "../src/core/surface-meta.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { runInboundPipeline } from "../src/channels/pipeline.ts";

const context = {} as Context;

function fakeHarness() {
  const store = new Map<string, Record<string, unknown>>();
  type Doc = { definition: { kind: string; initial: () => unknown } };
  const harness = {
    snapshot: async (doc: Doc) => structuredClone(store.get(doc.definition.kind) ?? doc.definition.initial()),
    commit: async (body: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map<string, Record<string, unknown>>();
      const open = (doc: Doc) => {
        if (!pending.has(doc.definition.kind)) {
          pending.set(doc.definition.kind, structuredClone(store.get(doc.definition.kind) ?? doc.definition.initial()) as Record<string, unknown>);
        }
        return pending.get(doc.definition.kind) as Record<string, unknown>;
      };
      const result = await body({ doc: async (doc: never) => open(doc) });
      for (const [kind, doc] of pending) store.set(kind, doc);
      return result;
    },
  };
  // @ts-expect-error test double implements only the harness methods the pipeline touches
  return harness as Harness;
}

function fakeConversation() {
  return {
    id: 7,
    abort: async () => {},
    reset: async () => {},
    submit: async () => ({ status: "accepted", wait: async () => ({ entry: "1", answer: "2", status: "done" }) }),
    compact: async () => undefined,
    configure: async () => {},
    agent: async () => ({ model: undefined, thinkingLevel: "off" }),
  };
}

function fakeChannel(delivered: string[]) {
  return {
    kind: "webhook",
    chunkPolicy: { maxChars: 4000, labelMaxChars: 80 },
    start: async () => {},
    stop: async () => {},
    notify: async (_surfaceId: string, text: string) => { delivered.push(text); },
    startTurn: async () => false,
    requestApproval: async () => ({ kind: "denied", by: "test" }),
    status: () => ({ kind: "webhook", enabled: true, ready: true, since: 1, flaps: 0 }),
  };
}

function makeDeps(harness: Harness, extra: Record<string, unknown> = {}) {
  const conversation = fakeConversation();
  const delivered: string[] = [];
  const createdThreads: unknown[] = [];
  const turnedPages: number[] = [];
  const runtime = {
    harness,
    conversationFor: async () => conversation,
    conversationForThread: async (_surfaceId: string, options: unknown) => {
      createdThreads.push(options);
      return conversation;
    },
    answerText: async () => "hello",
    turnPage: async (conversationId: number) => { turnedPages.push(conversationId); return undefined; },
    grantSession: async () => {},
    budget: async () => ({ spentToday: 0, limit: 0 }),
  };
  return {
    conversation,
    delivered,
    createdThreads,
    turnedPages,
    deps: {
      runtime,
      channel: fakeChannel(delivered),
      ownerIds: ["alice"],
      deliver: async (_surfaceId: string, text: string) => { delivered.push(text); },
      ...extra,
    },
  };
}

beforeEach(() => {
  resetTurnQueues();
  resetChannelState();
});

test("closed group rejects non-owners and owner non-commands, but owner /allow opens it", async () => {
  const harness = fakeHarness();
  const { deps, delivered } = makeDeps(harness);
  const surfaceId = "webhook:alerts:g1";
  const base = { kind: "webhook", surfaceId, chatType: "group", text: "hi" };

  const nonOwner = await runInboundPipeline(deps, { ...base, id: "g1", senderId: "bob" });
  assert.equal(nonOwner.handled, false);
  assert.equal(nonOwner.owner, false);
  assert.equal(nonOwner.reason, "surface is closed");

  const ownerPlain = await runInboundPipeline(deps, { ...base, id: "g2", senderId: "alice" });
  assert.equal(ownerPlain.handled, false);
  assert.equal(ownerPlain.owner, true);
  assert.equal(ownerPlain.reason, "surface is closed");

  const ownerAllow = await runInboundPipeline(deps, { ...base, id: "g3", senderId: "alice", text: "/allow" });
  assert.equal(ownerAllow.handled, true);
  assert.equal(ownerAllow.owner, true);
  assert.equal((await chatAccess(harness, context))[surfaceId], "group");
  assert.ok(delivered.some((text) => text.includes("已放行本会话")));
});

test("opened group with mentionsOnly ignores unmentioned non-owner messages", async () => {
  const harness = fakeHarness();
  const { deps } = makeDeps(harness, { mentionsOnly: true });
  const surfaceId = "webhook:alerts:g2";
  await setChatLevel(harness, context, surfaceId, "group");

  const ignored = await runInboundPipeline(deps, {
    kind: "webhook", id: "m1", surfaceId, senderId: "bob", text: "hi", chatType: "group", mentionedBot: false,
  });
  assert.equal(ignored.handled, false);
  assert.equal(ignored.reason, "not mentioned");

  const ownerCommand = await runInboundPipeline(deps, {
    kind: "webhook", id: "m2", surfaceId, senderId: "alice", text: "/allow", chatType: "group", mentionedBot: false,
  });
  assert.equal(ownerCommand.handled, true);
});

test("pipeline uses thread conversation, updates surface meta, finalizes progress and turns page", async () => {
  const harness = fakeHarness();
  const finished: string[] = [];
  const handle = {
    update: async (text: string) => { finished.push(`update:${text}`); },
    finish: async (text?: string) => { finished.push(`finish:${text ?? ""}`); },
  };
  const { deps, createdThreads, turnedPages } = makeDeps(harness, {
    createProgressHandle: async () => handle,
  });
  const surfaceId = "webhook:alerts:topic";
  const result = await runInboundPipeline(deps, {
    kind: "webhook", id: "t1", surfaceId, senderId: "alice", text: "question",
    chatType: "p2p", threadKey: "thread-1", chatTitle: "Topic title",
  });
  assert.equal(result.handled, true);
  assert.deepEqual(createdThreads, [{ threadKey: "thread-1", title: "Topic title" }]);
  const meta = (await surfaceMeta(harness, context))[surfaceId];
  assert.equal(meta?.chatName, "Topic title");
  assert.equal(meta?.chatType, "p2p");
  assert.ok(finished.some((entry) => entry.startsWith("finish:")));
  assert.deepEqual(turnedPages, [7]);
});

test("executeTurn passes settled.answer and firstEntry to runtime.answerText", async () => {
  const harness = fakeHarness();
  const calls: Array<{ answerId: unknown; fromId: unknown }> = [];
  const { deps, delivered } = makeDeps(harness);
  const customConversation = {
    ...fakeConversation(),
    submit: async () => ({
      status: "accepted",
      wait: async () => ({ entry: "26", answer: "30", status: "done" }),
    }),
  };
  deps.runtime.conversationFor = async () => customConversation;
  deps.runtime.answerText = async (_conv: unknown, answerId: unknown, fromId: unknown) => {
    calls.push({ answerId, fromId });
    return answerId === "30" ? "你好 alex" : "";
  };
  const result = await runInboundPipeline(deps, {
    kind: "webhook", id: "ans-1", surfaceId: "webhook:alerts:ans", senderId: "alice", text: "hi", chatType: "p2p",
  });
  assert.equal(result.handled, true);
  assert.deepEqual(calls, [{ answerId: "30", fromId: "26" }]);
  assert.deepEqual(delivered, ["你好 alex"]);
});

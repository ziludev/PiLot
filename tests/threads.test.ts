import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupThread, recordThread, threadIndex, topicTitle } from "../src/core/threads.ts";
import { createThreadServices } from "../src/harness-threads.ts";

/**
 * The rail names a topic by the message that opened it. Before this, the state
 * endpoint guessed from the topic's latest ask — and every topic older than 40
 * entries of tool loop guessed wrong, so the rail read `话题 8f1a4d` for all of
 * them. These pin the name to the fork and to nothing later.
 */

type Doc = { threads: Record<string, { conversationId: number; parentConversationId?: number; surfaceId?: string; title?: string; at: number }> };

function fakeHarness(doc: Doc) {
  return {
    snapshot: async () => doc,
    commit: async (body: (tx: { doc: () => Doc }) => Promise<void>) => {
      await body({ doc: () => doc });
    },
  };
}

const at = (text: string): string => topicTitle(text);

test("a topic's name is one line, no mention, cut where it stops being a name", () => {
  assert.equal(at("@ 帮我查下用户2100081353的日志"), "帮我查下用户2100081353的日志");
  assert.equal(at("  两行\n  文字  "), "两行 文字");
  assert.equal(at("[图片]").length, 4, "a message with no text still gives the topic a name");
  const long = "把客户端重写成单窗口，rail 管会话和任务，transcript 只读";
  assert.equal(at(long).length, 32);
  assert.ok(at(long).startsWith("把客户端重写成单窗口"), "the cut keeps the front of the ask");
});

test("the opening message names the topic, and a later turn does not rename it", async () => {
  const doc: Doc = { threads: {} };
  const harness = fakeHarness(doc);
  await recordThread(harness as never, undefined as never, "omt_1", 42, 7, "oc_x", "先查日志");
  assert.equal(doc.threads["omt_1"]?.title, "先查日志");
  await recordThread(harness as never, undefined as never, "omt_1", 42, 7, "oc_x");
  assert.equal(doc.threads["omt_1"]?.title, "先查日志", "a message without a title keeps the old one");
  assert.equal((await lookupThread(harness as never, undefined as never, "omt_1"))?.title, "先查日志");
});

test("a fork made before topics had names is backfilled without losing its parent", async () => {
  const doc: Doc = { threads: {} };
  const harness = fakeHarness(doc);
  await recordThread(harness as never, undefined as never, "omt_2", 43, 7, "oc_x");
  assert.equal(doc.threads["omt_2"]?.title, undefined);
  await recordThread(harness as never, undefined as never, "omt_2", 43, undefined, "oc_x", "补一个名字");
  assert.equal(doc.threads["omt_2"]?.title, "补一个名字");
  assert.equal(doc.threads["omt_2"]?.parentConversationId, 7, "the parent survives a merged write");
});

test("the index the state endpoint reads carries that name", async () => {
  const doc: Doc = {
    threads: {
      omt_3: { conversationId: 44, parentConversationId: 7, surfaceId: "oc_x", title: "订阅日志", at: 1 },
      omt_4: { conversationId: 45, parentConversationId: 7, surfaceId: "oc_x", at: 1 },
    },
  };
  const index = await threadIndex(fakeHarness(doc) as never, undefined as never);
  assert.equal(index["44"]?.title, "订阅日志");
  assert.equal(index["45"]?.title, undefined, "an unnamed fork falls back, it does not invent");
  assert.equal(index["45"]?.parent, 7);
});

function makeThreadServiceFixture(options: {
  threads?: Doc["threads"];
  messages?: Record<string, { conversationId: number; entryId: number; at: number }>;
  projects?: Record<string, string>;
  defaultModel: { provider: string; modelId: string };
  defaultThinking: "low" | "medium" | "high";
}) {
  const threadsDoc: Doc = { threads: { ...(options.threads ?? {}) } };
  const messagesDoc = { messages: { ...(options.messages ?? {}) } };
  const projectDoc = { byConversation: { ...(options.projects ?? {}) } };
  const forkCalls: Array<{ entryId: unknown; opts: { agent?: Record<string, unknown> } }> = [];
  const createCalls: Array<{ agent?: Record<string, unknown> }> = [];
  let nextId = 100;

  const convs = new Map<number, Record<string, unknown>>();
  const makeConv = (id: number) => {
    const conv = {
      id,
      fork: async (entryId: unknown, opts: { agent?: Record<string, unknown> }) => {
        forkCalls.push({ entryId, opts });
        const forked = makeConv(nextId++);
        convs.set(forked.id as number, forked);
        return forked;
      },
    };
    return conv;
  };
  const parentConv = makeConv(7);
  convs.set(7, parentConv);
  const existingTopic = makeConv(55);
  convs.set(55, existingTopic);

  const docFor = (token: { definition?: { kind?: string }; kind?: string }) => {
    const kind = token.definition?.kind ?? token.kind;
    if (kind === "app.threads") return threadsDoc;
    if (kind === "app.message-index") return messagesDoc;
    if (kind === "app.conversation-project") return projectDoc;
    return undefined;
  };
  const harness = {
    snapshot: async (token: { definition?: { kind?: string }; kind?: string }) => docFor(token),
    commit: async (body: (tx: { doc: (token: { definition?: { kind?: string }; kind?: string }) => unknown }) => Promise<void>) => {
      await body({
        doc: (token: { definition?: { kind?: string }; kind?: string }) => docFor(token) ?? {},
      });
    },
    conversation: async (id: number) => convs.get(id),
    createConversation: async (opts: { agent?: Record<string, unknown> }) => {
      createCalls.push(opts);
      const created = makeConv(nextId++);
      convs.set(created.id as number, created);
      return created;
    },
  };

  const services = createThreadServices({
    harness: harness as never,
    agentChangeNow: async () => ({
      model: options.defaultModel,
      thinkingLevel: options.defaultThinking,
      cwd: "/tmp/ws",
      maxTurns: 20,
    }),
    ensureCheckout: async () => undefined,
    cwdOf: async () => "/tmp/parent-wt",
    projectPathOf: async () => "/tmp/repo",
    conversationFor: async () => parentConv as never,
  });

  return { services, threadsDoc, projectDoc, forkCalls, createCalls, existingTopic };
}

test("newly forked topic applies latest default model and thinkingLevel instead of inheriting empty override", async () => {
  const fixture = makeThreadServiceFixture({
    messages: { msg_parent: { conversationId: 7, entryId: 12, at: 1 } },
    defaultModel: { provider: "openai", modelId: "gpt-5" },
    defaultThinking: "high",
  });
  const conv = await fixture.services.conversationForThread("oc_group", {
    threadKey: "omt_fork",
    parentMessageId: "msg_parent",
    title: "新话题",
  });
  assert.equal(conv.id, 100);
  assert.equal(fixture.forkCalls.length, 1);
  assert.deepEqual(fixture.forkCalls[0]?.opts.agent, {
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "high",
  });
  assert.equal(fixture.threadsDoc.threads["omt_fork"]?.parentConversationId, 7);
});

test("standalone new topic creates a fresh conversation with the latest default model and parent project/cwd", async () => {
  const fixture = makeThreadServiceFixture({
    projects: { "7": "proj-alpha" },
    defaultModel: { provider: "magpie", modelId: "group/fast" },
    defaultThinking: "medium",
  });
  const conv = await fixture.services.conversationForThread("oc_group", {
    threadKey: "omt_standalone",
    title: "独立话题",
  });
  assert.equal(conv.id, 100);
  assert.equal(fixture.createCalls.length, 1);
  assert.deepEqual(fixture.createCalls[0]?.agent, {
    model: { provider: "magpie", modelId: "group/fast" },
    thinkingLevel: "medium",
    cwd: "/tmp/parent-wt",
    maxTurns: 20,
  });
  assert.equal(fixture.projectDoc.byConversation["100"], "proj-alpha");
  assert.equal(fixture.threadsDoc.threads["omt_standalone"]?.conversationId, 100);
  assert.equal(fixture.threadsDoc.threads["omt_standalone"]?.parentConversationId, 7);
});

test("follow-up in an existing topic keeps the existing conversation untouched", async () => {
  const fixture = makeThreadServiceFixture({
    threads: { omt_existing: { conversationId: 55, parentConversationId: 7, surfaceId: "oc_group", title: "老话题", at: 1 } },
    defaultModel: { provider: "openai", modelId: "gpt-5" },
    defaultThinking: "high",
  });
  const conv = await fixture.services.conversationForThread("oc_group", {
    threadKey: "omt_existing",
    title: "不该覆盖",
  });
  assert.equal(conv.id, 55);
  assert.equal(fixture.forkCalls.length, 0);
  assert.equal(fixture.createCalls.length, 0);
});

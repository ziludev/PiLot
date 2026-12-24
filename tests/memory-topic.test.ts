import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChatMemory,
  GlobalMemory,
  WorkMemory,
  addChatNote,
  chatNotes,
  memoryExtension,
  memoryTools,
  type Note,
} from "../src/extensions/memory.ts";
import { ChatPolicy } from "../src/core/access.ts";

/**
 * A Feishu topic is forked into a conversation of its own, but the group's memory belongs to the
 * group. `memoryFrom` points the topic's notes at the chat it branched from; these assert the
 * injection, the tools and `/memo` all read and write that one list.
 */

const GROUP = 1;
const TOPIC = 2;

function note(text: string): Note {
  return { at: "2026-12-01T00:00:00.000Z", text };
}

/** Chat notes keyed by conversation: the topic has a list of its own that must stay empty. */
type Memory = { byChat: Map<number, Note[]>; global: Note[]; work: Note[] };

function seeded(): Memory {
  return {
    byChat: new Map([
      [GROUP, [note("需求文档 https://presence.feishu.cn/wiki/KV0Sw8nx")]],
      [TOPIC, []],
    ]),
    global: [note("回复先给结论")],
    work: [note("dora-service 在 dev 命名空间")],
  };
}

function policyOf(memory: Memory, conversationId: number, policy: Record<string, unknown>) {
  const list = (id: number): { notes: Note[] } => {
    let notes = memory.byChat.get(id);
    if (notes === undefined) {
      notes = [];
      memory.byChat.set(id, notes);
    }
    return { notes };
  };
  const docOf = (doc: unknown, key: number) => {
    if (doc === GlobalMemory) return { notes: memory.global };
    if (doc === WorkMemory) return { notes: memory.work };
    if (doc === ChatMemory) return list(key);
    throw new Error("unexpected doc");
  };
  const read = async (doc: unknown, idOrContext?: unknown) => {
    if (doc === ChatPolicy) return policy;
    return docOf(doc, typeof idOrContext === "number" ? idOrContext : conversationId);
  };
  return {
    conversationId,
    snapshot: read,
    commit: async (body: (tx: { doc: (doc: unknown, key: number) => { notes: Note[] } }) => Promise<void>) => {
      await body({ doc: (doc: unknown, key: number) => docOf(doc, key) });
    },
  };
}

type Tool = {
  name: string;
  execute: (
    args: Record<string, unknown>,
    api: never,
    context: never,
  ) => Promise<{ output: Array<{ text: string }> }>;
};

function tool(name: string): Tool {
  const found = memoryTools.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `tool ${name} exists`);
  return found as unknown as Tool;
}

/** The `chat_memory` section, which is what the model actually sees each turn. */
const chatSection = (memoryExtension.sections ?? [])[2] as unknown as {
  render: (
    input: { conversationId: number; read: { snapshot: (doc: unknown, key?: unknown) => Promise<unknown> } },
    context: never,
  ) => Promise<string | undefined>;
};

async function injected(memory: Memory, conversationId: number, policy: Record<string, unknown>) {
  const api = policyOf(memory, conversationId, policy);
  const text = await chatSection.render({ conversationId, read: { snapshot: api.snapshot } }, undefined as never);
  return text ?? "";
}

const TOPIC_POLICY = { isolated: true, memoryFrom: GROUP };
const PLAIN_TOPIC = { isolated: true };

test("a group topic is injected with the group's notes", async () => {
  const text = await injected(seeded(), TOPIC, TOPIC_POLICY);
  assert.match(text, /需求文档/);
});

test("a topic that was never pointed anywhere keeps its own, empty memory", async () => {
  assert.equal(await injected(seeded(), TOPIC, PLAIN_TOPIC), "");
});

test("recall inside a topic searches the group's notes", async () => {
  const result = await tool("recall").execute(
    { query: "需求文档" },
    policyOf(seeded(), TOPIC, TOPIC_POLICY) as never,
    undefined as never,
  );
  assert.match(result.output[0]?.text ?? "", /\[本对话\] 2026-12-01 需求文档/);
});

test("remember inside a topic writes the group's list, not a copy in the topic", async () => {
  const memory = seeded();
  await tool("remember").execute(
    { text: "这个群只讨论 iOS 恋爱铃", scope: "chat" },
    policyOf(memory, TOPIC, TOPIC_POLICY) as never,
    undefined as never,
  );
  assert.deepEqual(
    memory.byChat.get(GROUP)?.map((entry) => entry.text),
    ["需求文档 https://presence.feishu.cn/wiki/KV0Sw8nx", "这个群只讨论 iOS 恋爱铃"],
  );
  assert.deepEqual(memory.byChat.get(TOPIC), [], "the topic keeps no second copy");
});

test("forget inside a topic removes from the group's list", async () => {
  const memory = seeded();
  await tool("forget").execute({ keyword: "需求文档" }, policyOf(memory, TOPIC, TOPIC_POLICY) as never, undefined as never);
  assert.deepEqual(memory.byChat.get(GROUP), []);
});

/** `/memo` goes through these helpers, not the tools. */
function fakeHarness(memory: Memory, policies: Map<number, Record<string, unknown>>) {
  return {
    snapshot: async (doc: unknown, idOrContext?: unknown) => {
      if (doc === ChatPolicy) return policies.get(idOrContext as number);
      if (doc === ChatMemory) {
        let notes = memory.byChat.get(idOrContext as number);
        if (notes === undefined) {
          notes = [];
          memory.byChat.set(idOrContext as number, notes);
        }
        return { notes };
      }
      if (doc === GlobalMemory) return { notes: memory.global };
      if (doc === WorkMemory) return { notes: memory.work };
      throw new Error("unexpected doc");
    },
    commit: async (
      body: (tx: { doc: (doc: unknown, key: number) => { notes: Note[] } }) => Promise<void>,
    ) => {
      await body({
        doc: (doc: unknown, key: number) => {
          if (doc !== ChatMemory) throw new Error("unexpected doc");
          let notes = memory.byChat.get(key);
          if (notes === undefined) {
            notes = [];
            memory.byChat.set(key, notes);
          }
          return { notes };
        },
      });
    },
  };
}

test("/memo add in a topic lands in the group's list", async () => {
  const memory = seeded();
  const harness = fakeHarness(memory, new Map([[TOPIC, TOPIC_POLICY]]));
  const result = await addChatNote(harness as never, undefined as never, TOPIC, "技术方案 docx/WtrBdu1uCo12");
  assert.equal(result.total, 2);
  assert.equal(memory.byChat.get(TOPIC)?.length, 0);
  assert.equal(memory.byChat.get(GROUP)?.length, 2);
});

test("/memo (no args) in a topic lists the group's notes", async () => {
  const memory = seeded();
  const harness = fakeHarness(memory, new Map([[TOPIC, TOPIC_POLICY]]));
  const notes = await chatNotes(harness as never, undefined as never, TOPIC);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.text ?? "", /需求文档/);
});

test("a topic with no memoryFrom still reads its own notes", async () => {
  const memory = seeded();
  memory.byChat.set(TOPIC, [note("这个话题自己的笔记")]);
  const harness = fakeHarness(memory, new Map([[TOPIC, PLAIN_TOPIC]]));
  const notes = await chatNotes(harness as never, undefined as never, TOPIC);
  assert.deepEqual(
    notes.map((entry) => entry.text),
    ["这个话题自己的笔记"],
  );
});

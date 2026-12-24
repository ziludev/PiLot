import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

/** A port nothing else is holding: config is fixed at import, so it has to be picked first. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

const port = await freePort();
const token = "client-phase2-route-test-token";
process.env["AGENT_HTTP_PORT"] = String(port);
process.env["AGENT_HTTP_TOKEN"] = token;

const { startAgentServer } = await import("../src/server/index.ts");
const { GlobalMemory, WorkMemory, ChatMemory, MemoryTombstones } = await import("../src/extensions/memory.ts");
const { ChatPolicy } = await import("../src/core/access.ts");
const { LedgerDoc } = await import("../src/extensions/ledger.ts");
const { HandoffDoc } = await import("../src/extensions/handoff.ts");
const { Agents } = await import("../src/extensions/agents.ts");
const { claimClarify } = await import("../src/extensions/clarify.ts");
const { openPage } = await import("../src/extensions/pages.ts");
const { claimDone } = await import("../src/extensions/done.ts");

type Note = { at: string; text: string; source?: string };
const state = {
  global: { notes: [] as Note[] },
  work: { notes: [] as Note[] },
  chat: { 7: { notes: [] as Note[] } },
  policy: { 7: {} as Record<string, unknown> },
  ledger: { byConversation: { "7": { title: "t", items: [{ text: "a", done: true }], at: 1 } } },
  handoff: { byConversation: { "7": { text: "上一页交接", at: 2 } } },
  agents: { 7: { agents: { 小助手: { role: "coder", conversationId: 44, status: "working", current: "写测试", last: "完成 A", updatedAt: 3 } } } },
  tombstones: { texts: [] as string[] },
};

const conversation = {
  id: 7,
  entries: async () => ({ items: [], next: undefined }),
  agent: async () => ({ model: { provider: "p", id: "m" }, thinkingLevel: "high" }),
  submit: async () => ({ id: 1, wait: async () => ({ status: "done" }) }),
};

const runtime = {
  harness: {
    conversation: async () => conversation,
    snapshot: async (doc: unknown, first?: unknown) => {
      if (doc === ChatPolicy) return state.policy[Number(first)] ?? {};
      if (doc === GlobalMemory) return state.global;
      if (doc === WorkMemory) return state.work;
      if (doc === ChatMemory) return state.chat[Number(first)] ?? { notes: [] };
      if (doc === LedgerDoc) return state.ledger;
      if (doc === HandoffDoc) return state.handoff;
      if (doc === Agents) return state.agents[Number(first)] ?? { agents: {} };
      if (doc === MemoryTombstones) return state.tombstones;
      return undefined;
    },
    commit: async (body: (tx: { doc: (doc: unknown, conv?: unknown) => unknown }) => Promise<void>) => {
      await body({
        doc: (doc: unknown, conv?: unknown) => {
          if (doc === GlobalMemory) return state.global;
          if (doc === WorkMemory) return state.work;
          if (doc === ChatMemory) {
            const key = Number(conv);
            state.chat[key] ??= { notes: [] };
            return state.chat[key];
          }
          if (doc === MemoryTombstones) return state.tombstones;
          throw new Error("unexpected doc");
        },
      });
    },
  },
  attachSurface: async () => {},
  approvalWaits: async () => [],
};

let server: { port: number; close(): Promise<void> };

before(async () => {
  server = await startAgentServer(runtime as never);
});

after(async () => {
  await server.close();
});

const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

test("GET /api/conversation carries ledger, handoff, agents, clarify, pages and done claim", async () => {
  const now = Date.now();
  claimClarify("7", { question: "选哪个？", options: ["A", "B"], at: now });
  const page = openPage({ title: "登录", hint: "验证码", kind: "code", conversationId: 7 }, now);
  claimDone("7", { met: true, why: "全绿", at: now + 1 });

  const res = await fetch(`http://127.0.0.1:${port}/api/conversation?id=7`, { headers });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal((body["ledger"] as { title: string }).title, "t");
  assert.equal((body["handoff"] as { text: string }).text, "上一页交接");
  const agents = body["agents"] as Array<Record<string, unknown>>;
  assert.equal(agents.length, 1);
  assert.equal(agents[0]?.["name"], "小助手");
  assert.equal(agents[0]?.["current"], "写测试");
  assert.deepEqual(body["pendingClarify"], { question: "选哪个？", options: ["A", "B"], at: now });
  const pages = body["pendingPages"] as Array<Record<string, unknown>>;
  assert.equal(pages.length, 1);
  assert.equal(pages[0]?.["token"], page.token);
  assert.equal("value" in (pages[0] as object), false);
  assert.deepEqual(body["doneClaim"], { met: true, why: "全绿", at: now + 1 });

  const submitted = await fetch(`http://127.0.0.1:${port}/api/submit`, {
    method: "POST",
    headers,
    body: JSON.stringify({ conversationId: 7, text: "A" }),
  });
  assert.equal(submitted.status, 200);
  const again = (await (await fetch(`http://127.0.0.1:${port}/api/conversation?id=7`, { headers })).json()) as Record<string, unknown>;
  assert.equal(again["pendingClarify"], null);
  assert.equal(again["doneClaim"], null);
});

test("POST /api/memory/add and /api/memory/delete edit notes with a client receipt", async () => {
  const add = await fetch(`http://127.0.0.1:${port}/api/memory/add`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "global", text: "先给结论" }),
  });
  assert.equal(add.status, 200);
  assert.equal(state.global.notes[0]?.text, "先给结论");
  assert.equal(state.global.notes[0]?.source, "client");

  const del = await fetch(`http://127.0.0.1:${port}/api/memory/delete`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "global", text: "先给结论" }),
  });
  assert.equal(del.status, 200);
  assert.equal(state.global.notes.length, 0);
  assert.deepEqual(state.tombstones.texts, ["先给结论"]);

  const bad = await fetch(`http://127.0.0.1:${port}/api/memory/add`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "chat", text: "没有会话" }),
  });
  assert.equal(bad.status, 400);
});

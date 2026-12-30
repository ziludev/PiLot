import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, registerApproval } from "../src/core/approvals.ts";
import { setChatLevel } from "../src/core/access.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { createWebhookChannel, type WebhookChannel } from "../src/channels/webhook.ts";
import type { ChannelRuntime } from "../src/channels/types.ts";

const SECRET = "test-webhook-secret";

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
  const conversation = {
    id: 7,
    abort: async () => {},
    reset: async () => {},
    submit: async () => ({ status: "accepted", wait: async () => ({ entry: "1", answer: "2", status: "done" }) }),
    compact: async () => undefined,
    agent: async () => ({ model: undefined, thinkingLevel: "off" }),
  };
  // @ts-expect-error test double implements only the conversation methods the pipeline touches
  return conversation as Conversation;
}

function fakeRuntime(harness: Harness): ChannelRuntime {
  const conversation = fakeConversation();
  // @ts-expect-error test double implements only the runtime methods this pipeline uses
  return {
    harness,
    conversationFor: async () => conversation,
    conversationForThread: async () => conversation,
    answerText: async () => "hello from fake",
    turnPage: async () => undefined,
    grantSession: async () => {},
  } satisfies Partial<ChannelRuntime>;
}

function sign(body: string): string {
  return `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
}

async function withServer(channel: WebhookChannel, run: (base: string) => Promise<void>): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void channel.handleHttp(req, res, url, url.pathname).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function post(url: string, body: string, extraHeaders: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pilot-signature-256": sign(body), ...extraHeaders },
    body,
  });
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

let channels: WebhookChannel[] = [];

beforeEach(() => {
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
  channels = [];
});

afterEach(async () => {
  for (const channel of channels) await channel.stop?.();
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
});

function makeChannel(now?: () => number): { channel: WebhookChannel; runtime: ChannelRuntime } {
  const runtime = fakeRuntime(fakeHarness());
  const channel = createWebhookChannel({ runtime, secret: SECRET, allowedSenders: ["alice"], now });
  channels.push(channel);
  return { channel, runtime };
}

test("webhook rejects bad signatures and replies synchronously when wait is true", async () => {
  const { channel } = makeChannel();
  await channel.start?.();
  await withServer(channel, async (base) => {
    const body = JSON.stringify({ senderId: "alice", text: "ping", sessionId: "sync-1", id: "m1", wait: true });
    const bad = await fetch(`${base}/channels/webhook/alerts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pilot-signature-256": "sha256=deadbeef" },
      body,
    });
    assert.equal(bad.status, 401);

    const good = await post(`${base}/channels/webhook/alerts`, body);
    assert.equal(good.status, 200);
    const json = await good.json() as { ok: boolean; surfaceId: string; status: string; answer: string; conversationId: number };
    assert.equal(json.ok, true);
    assert.equal(json.surfaceId, "webhook:alerts:sync-1");
    assert.equal(json.status, "done");
    assert.equal(json.answer, "hello from fake");
    assert.equal(json.conversationId, 7);

    const replay = await post(`${base}/channels/webhook/alerts`, body);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { status: string }).status, "duplicate");
  });
});

test("webhook wait:true returns 403 when a non-owner hits a closed surface", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const channel = createWebhookChannel({ runtime, secret: SECRET, allowedSenders: ["alice"] });
  channels.push(channel);
  await channel.start?.();
  await setChatLevel(harness, context, "webhook:alerts:closed-1", "closed");
  await withServer(channel, async (base) => {
    const body = JSON.stringify({ senderId: "mallory", text: "hi", sessionId: "closed-1", id: "closed-msg-1", wait: true });
    const response = await post(`${base}/channels/webhook/alerts`, body);
    assert.equal(response.status, 403);
    const json = await response.json() as { ok: boolean; status: string };
    assert.equal(json.ok, false);
    assert.equal(json.status, "surface is closed");
  });
});

test("webhook rejects stale timestamps when a replay window is set", async () => {
  const { channel } = makeChannel(() => 1_000_000_000);
  await channel.start?.();
  await withServer(channel, async (base) => {
    const body = JSON.stringify({ senderId: "alice", text: "ping", id: "stale-1" });
    const stale = await post(`${base}/channels/webhook/alerts`, body, { "x-pilot-timestamp": "900" });
    assert.equal(stale.status, 401);
    const fresh = await post(`${base}/channels/webhook/alerts`, body, { "x-pilot-timestamp": "1000000" });
    assert.equal(fresh.status, 202);
  });
});

test("async webhook posts signed reply callbacks", async () => {
  const { channel } = makeChannel();
  await channel.start?.();
  const callbacks: { raw: string; signature: string | undefined; body: unknown }[] = [];
  const callbackServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const raw = Buffer.concat(chunks).toString("utf8");
    callbacks.push({ raw, signature: req.headers["x-pilot-signature-256"] as string | undefined, body: JSON.parse(raw) });
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
  const address = callbackServer.address();
  assert.ok(address !== null && typeof address === "object");
  const callbackUrl = `http://127.0.0.1:${address.port}/callback`;
  try {
    await withServer(channel, async (base) => {
      const body = JSON.stringify({ senderId: "alice", text: "async", sessionId: "async-1", id: "a1", callbackUrl });
      const response = await post(`${base}/channels/webhook/alerts`, body);
      assert.equal(response.status, 202);
      const json = await response.json() as { accepted: boolean; surfaceId: string };
      assert.equal(json.accepted, true);
      assert.equal(json.surfaceId, "webhook:alerts:async-1");
      await waitFor(() => callbacks.length === 1);
    });
    assert.equal(callbacks[0]?.signature, sign(callbacks[0]?.raw ?? ""));
    assert.deepEqual(callbacks[0]?.body, { type: "reply", surfaceId: "webhook:alerts:async-1", text: "hello from fake" });
  } finally {
    await new Promise<void>((resolve, reject) => callbackServer.close((err) => (err ? reject(err) : resolve())));
  }
});

test("webhook approval endpoint is owner-only and resolves pending approvals", async () => {
  const { channel } = makeChannel();
  await channel.start?.();
  await withServer(channel, async (base) => {
    const denied = await post(`${base}/channels/webhook/default/approval`, JSON.stringify({ senderId: "mallory", callId: "call-12345678", action: "approve" }));
    assert.equal(denied.status, 403);

    const decisions: unknown[] = [];
    registerApproval({
      callId: "call-12345678",
      conversationId: 7,
      tool: "bash",
      reason: "test",
      summary: "ls",
      surfaceId: "webhook:alerts:s1",
      resolve: (decision) => decisions.push(decision),
    });
    const approved = await post(`${base}/channels/webhook/default/approval`, JSON.stringify({ senderId: "alice", callId: "12345678", action: "approve" }));
    assert.equal(approved.status, 200);
    const json = await approved.json() as { ok: boolean; callId: string; granted: unknown[]; action: string };
    assert.deepEqual({ ok: json.ok, callId: json.callId, action: json.action }, {
      ok: true,
      callId: "call-12345678",
      action: "approve",
    });
    assert.deepEqual(json.granted, []);
    assert.deepEqual(decisions, [{ kind: "approved", by: "webhook:alice", pick: "approve" }]);
  });
});

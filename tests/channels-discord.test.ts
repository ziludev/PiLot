import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals } from "../src/core/approvals.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import { createDiscordChannel, type DiscordChannel } from "../src/channels/discord.ts";
import type { ChannelRuntime } from "../src/channels/types.ts";
import type { SocketLike } from "../src/channels/socket.ts";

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

class FakeSocket implements SocketLike {
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  private openHandler: (() => void) | undefined;
  private messageHandler: ((data: string) => void) | undefined;
  private closeHandler: ((code: number, reason: string) => void) | undefined;
  private errorHandler: ((error: Error) => void) | undefined;

  constructor(url: string) {
    this.url = url;
  }

  onOpen(callback: () => void): void {
    this.openHandler = callback;
  }

  onMessage(callback: (data: string) => void): void {
    this.messageHandler = callback;
  }

  onClose(callback: (code: number, reason: string) => void): void {
    this.closeHandler = callback;
  }

  onError(callback: (error: Error) => void): void {
    this.errorHandler = callback;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.(1000, "test close");
  }

  terminate(): void {
    this.close();
  }

  emitOpen(): void {
    this.openHandler?.();
  }

  emitMessage(data: string): void {
    this.messageHandler?.(data);
  }
}

type FetchCall = { url: string; method: string; body: Record<string, unknown> | undefined; authorization: string | undefined };

function makeFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    let body: Record<string, unknown> | undefined;
    if (rawBody !== undefined) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch (error: unknown) {
        throw new Error(`test fetch could not parse body: ${String(error)}`);
      }
    }
    const headers = new Headers(init?.headers);
    const call: FetchCall = { url, method: init?.method ?? "GET", body, authorization: headers.get("authorization") ?? undefined };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let channels: DiscordChannel[] = [];

beforeEach(() => {
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
  channels = [];
});

afterEach(async () => {
  for (const channel of channels) await channel.stop();
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
});

function makeChannel(runtime: ChannelRuntime, fetchImpl: typeof fetch, sockets: FakeSocket[], extra: Partial<Parameters<typeof createDiscordChannel>[0]> = {}): DiscordChannel {
  const channel = createDiscordChannel({
    runtime,
    token: "discord-token",
    apiBase: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test/?v=10&encoding=json",
    allowedSenders: ["U1"],
    allowedChats: ["C1"],
    fetch: fetchImpl,
    createSocket: (url) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock;
    },
    retryBaseMs: 11,
    retryMaxMs: 33,
    ...extra,
  });
  channels.push(channel);
  return channel;
}

test("discord gateway identifies and answers MESSAGE_CREATE over REST v10", async () => {
  const posts: FetchCall[] = [];
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/channels/C1/messages") && call.method === "POST") {
      posts.push(call);
      return jsonResponse({ id: "m1", channel_id: "C1" });
    }
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  assert.equal(sockets.length, 1);
  const sock = sockets[0];
  assert.ok(sock !== undefined);
  sock.emitOpen();
  sock.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  assert.ok(sock.sent.some((raw) => {
    const parsed = JSON.parse(raw) as { op?: number; d?: { token?: string; intents?: number } };
    return parsed.op === 2 && parsed.d?.token === "discord-token" && typeof parsed.d?.intents === "number";
  }));
  sock.emitMessage(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1", user: { id: "BOT" } } }));
  await waitFor(() => channel.status().ready);
  sock.emitMessage(JSON.stringify({
    op: 0,
    s: 2,
    t: "MESSAGE_CREATE",
    d: { id: "msg-1", channel_id: "C1", author: { id: "U1" }, content: "hi", mentions: [] },
  }));
  await waitFor(() => posts.length === 1);
  await channel.stop();
  assert.equal(posts[0]?.body?.content, "hello from fake");
  assert.equal(posts[0]?.body?.components, undefined);
  assert.ok(calls.find((call) => call.url.endsWith("/channels/C1/messages"))?.authorization === "Bot discord-token");
});

test("discord chunks long notifications at 2000 characters", async () => {
  const posts: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/channels/C1/messages") && call.method === "POST") {
      posts.push(call);
      return jsonResponse({ id: `m-${String(posts.length)}`, channel_id: "C1" });
    }
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, []);
  await channel.notify("discord:C1", "z".repeat(4_500));
  assert.equal(posts.length, 3);
  const contents = posts.map((call) => String(call.body?.content ?? ""));
  assert.ok(contents.every((text) => text.length <= 2000));
  assert.equal(contents.join("").length, 4_500);
});

test("discord component buttons authorize owners, resolve approvals, and edit the message", async () => {
  const posts: FetchCall[] = [];
  const patches: FetchCall[] = [];
  const callbacks: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/channels/C1/messages") && call.method === "POST") {
      posts.push(call);
      return jsonResponse({ id: "m-approval", channel_id: "C1" });
    }
    if (call.url.endsWith("/channels/C1/messages/m-approval") && call.method === "PATCH") {
      patches.push(call);
      return jsonResponse({ id: "m-approval", channel_id: "C1" });
    }
    if (call.url.includes("/interactions/") && call.url.endsWith("/callback")) {
      callbacks.push(call);
      return noContent();
    }
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await rememberChannelOwnerSurface(harness, context, "discord", "discord:C1");
  const channel = makeChannel(runtime, fetchImpl, sockets);
  await channel.start();
  const sock = sockets[0];
  assert.ok(sock !== undefined);
  sock.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  sock.emitMessage(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "sess-approval", user: { id: "BOT" } } }));
  const decisionPromise = channel.requestApproval({
    callId: "call-12345678",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "ls",
    surfaceId: "discord:C1",
    timeoutMs: 5_000,
  });
  await waitFor(() => posts.length === 1);
  const components = posts[0]?.body?.components as { components?: { custom_id?: string }[] }[] | undefined;
  const approveId = components?.[0]?.components?.find((component) => component.custom_id === "apr:approve:12345678")?.custom_id;
  assert.equal(approveId, "apr:approve:12345678");

  let settled = false;
  void decisionPromise.then(() => { settled = true; });
  sock.emitMessage(JSON.stringify({
    op: 0,
    s: 2,
    t: "INTERACTION_CREATE",
    d: {
      id: "i-unauthorized",
      token: "itok-0",
      type: 3,
      channel_id: "C1",
      member: { user: { id: "U2" } },
      data: { custom_id: approveId },
    },
  }));
  await waitFor(() => callbacks.length === 1);
  assert.equal(callbacks[0]?.body?.type, 4);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);

  sock.emitMessage(JSON.stringify({
    op: 0,
    s: 3,
    t: "INTERACTION_CREATE",
    d: {
      id: "i-owner",
      token: "itok-1",
      type: 3,
      channel_id: "C1",
      member: { user: { id: "U1" } },
      data: { custom_id: approveId },
    },
  }));
  const decision = await decisionPromise;
  assert.equal(decision.kind, "approved");
  assert.equal(decision.by, "discord:U1");
  await waitFor(() => patches.length === 1);
  assert.equal(callbacks.length, 2);
  assert.equal(callbacks[1]?.body?.type, 6);
  assert.deepEqual(patches[0]?.body?.components, []);
  assert.match(String(patches[0]?.body?.content ?? ""), /已允许/);
});

test("discord keeps the session when op 9 reports d=true", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  const first = sockets[0];
  assert.ok(first !== undefined);
  first.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  first.emitMessage(JSON.stringify({ op: 0, s: 42, t: "READY", d: { session_id: "sess-keep", user: { id: "BOT" } } }));
  await waitFor(() => channel.status().ready);
  first.emitMessage(JSON.stringify({ op: 9, d: true }));
  await waitFor(() => sockets.length === 2);
  const second = sockets[1];
  assert.ok(second !== undefined);
  second.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  assert.ok(second.sent.some((raw) => {
    const parsed = JSON.parse(raw) as { op?: number; d?: { session_id?: string; seq?: number } };
    return parsed.op === 6 && parsed.d?.session_id === "sess-keep" && parsed.d?.seq === 42;
  }));
  await channel.stop();
});

test("discord clears the session when op 9 reports d=false", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  const first = sockets[0];
  assert.ok(first !== undefined);
  first.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  first.emitMessage(JSON.stringify({ op: 0, s: 9, t: "READY", d: { session_id: "sess-drop", user: { id: "BOT" } } }));
  await waitFor(() => channel.status().ready);
  first.emitMessage(JSON.stringify({ op: 9, d: false }));
  await waitFor(() => sockets.length === 2);
  const second = sockets[1];
  assert.ok(second !== undefined);
  second.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  assert.ok(second.sent.some((raw) => {
    const parsed = JSON.parse(raw) as { op?: number; d?: { token?: string; session_id?: string } };
    return parsed.op === 2 && parsed.d?.token === "discord-token";
  }));
  assert.equal(second.sent.some((raw) => {
    const parsed = JSON.parse(raw) as { op?: number };
    return parsed.op === 6;
  }), false);
  await channel.stop();
});

test("discord redacts token from lastError", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    throw new Error(`rejected discord-secret-token for ${call.url}`);
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, [], { token: "discord-secret-token" });
  await channel.notify("discord:C1", "hello");
  const message = channel.status().lastError ?? "";
  assert.match(message, /\[REDACTED\]/);
  assert.equal(message.includes("discord-secret-token"), false);
});

test("discord resumes a session after reconnect with bounded backoff", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    throw new Error(`unexpected discord URL ${call.method} ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  const first = sockets[0];
  assert.ok(first !== undefined);
  first.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  first.emitMessage(JSON.stringify({ op: 0, s: 42, t: "READY", d: { session_id: "sess-resume", user: { id: "BOT" } } }));
  await waitFor(() => channel.status().ready);
  first.close();
  await waitFor(() => sockets.length === 2);
  const second = sockets[1];
  assert.ok(second !== undefined);
  second.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  assert.ok(second.sent.some((raw) => {
    const parsed = JSON.parse(raw) as { op?: number; d?: { session_id?: string; seq?: number } };
    return parsed.op === 6 && parsed.d?.session_id === "sess-resume" && parsed.d?.seq === 42;
  }));
  await channel.stop();
  assert.ok(channel.status().flaps >= 1);
});

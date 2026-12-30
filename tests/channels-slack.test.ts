import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, resolveApproval } from "../src/core/approvals.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import { createSlackChannel, type SlackChannel } from "../src/channels/slack.ts";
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

  emitError(error: Error): void {
    this.errorHandler?.(error);
  }
}

type FetchCall = { url: string; method: string; body: Record<string, unknown> | undefined; authorization: string | undefined; contentType: string | undefined };

function makeFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    let body: Record<string, unknown> | undefined;
    if (rawBody !== undefined && rawBody.length > 0) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch (error: unknown) {
        throw new Error(`test fetch could not parse body: ${String(error)}`);
      }
    }
    const headers = new Headers(init?.headers);
    const call: FetchCall = {
      url,
      method: init?.method ?? "GET",
      body,
      authorization: headers.get("authorization") ?? undefined,
      contentType: headers.get("content-type") ?? undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let channels: SlackChannel[] = [];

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

function makeChannel(runtime: ChannelRuntime, fetchImpl: typeof fetch, sockets: FakeSocket[], extra: Partial<Parameters<typeof createSlackChannel>[0]> = {}): SlackChannel {
  const channel = createSlackChannel({
    runtime,
    botToken: "xoxb-test",
    appToken: "xapp-test",
    apiBase: "https://slack.test/api",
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

test("slack socket mode acknowledges events, threads channel replies, and uses bot auth", async () => {
  const posts: FetchCall[] = [];
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    if (call.url.endsWith("/chat.postMessage")) {
      posts.push(call);
      return jsonResponse({ ok: true, ts: "1700000000.000200" });
    }
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  const sock = sockets[0];
  assert.ok(sock !== undefined);
  sock.emitOpen();
  sock.emitMessage(JSON.stringify({ type: "hello" }));
  sock.emitMessage(JSON.stringify({
    type: "events_api",
    envelope_id: "env-1",
    payload: {
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U1",
        text: "<@UBOT> hello",
        ts: "1700000000.000100",
        thread_ts: "1700000000.000010",
      },
    },
  }));
  await waitFor(() => posts.length === 1);
  await channel.stop();
  assert.ok(sock.sent.includes(JSON.stringify({ envelope_id: "env-1" })));
  assert.equal(posts[0]?.body?.channel, "C1");
  assert.equal(posts[0]?.body?.thread_ts, "1700000000.000010");
  assert.equal(posts[0]?.body?.text, "hello from fake");
  assert.ok(calls.find((call) => call.url.endsWith("/auth.test"))?.authorization === "Bearer xoxb-test");
  assert.ok(calls.find((call) => call.url.endsWith("/apps.connections.open"))?.authorization === "Bearer xapp-test");
});

test("slack block kit approval buttons resolve owner actions and update the message", async () => {
  const posts: FetchCall[] = [];
  const updates: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    if (call.url.endsWith("/chat.postMessage")) {
      posts.push(call);
      return jsonResponse({ ok: true, ts: "1700000000.000300" });
    }
    if (call.url.endsWith("/chat.update")) {
      updates.push(call);
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await rememberChannelOwnerSurface(harness, context, "slack", "slack:C1");
  const channel = makeChannel(runtime, fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  sockets[0]?.emitOpen();
  const decisionPromise = channel.requestApproval({
    callId: "call-12345678",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "ls",
    surfaceId: "slack:C1",
    timeoutMs: 5_000,
  });
  await waitFor(() => posts.length === 1);
  const blocks = posts[0]?.body?.blocks as { type: string; elements?: { action_id?: string; value?: string }[] }[] | undefined;
  const actions = blocks?.find((block) => block.type === "actions");
  const approve = actions?.elements?.find((element) => element.action_id === "apr:approve:12345678");
  assert.equal(approve?.value, "apr:approve:12345678");
  sockets[0]?.emitMessage(JSON.stringify({
    type: "interactive",
    envelope_id: "env-2",
    payload: {
      type: "block_actions",
      user: { id: "U1" },
      channel: { id: "C1" },
      message: { ts: "1700000000.000300" },
      actions: [{ action_id: approve?.action_id, value: approve?.value }],
    },
  }));
  const decision = await decisionPromise;
  assert.equal(decision.kind, "approved");
  assert.equal(decision.by, "slack:U1");
  await waitFor(() => updates.length === 1);
  const updatedBlocks = updates[0]?.body?.blocks as { type: string }[] | undefined;
  assert.equal(updatedBlocks?.some((block) => block.type === "actions"), false);
});

test("slack approval falls back to text when Block Kit post has no ts", async () => {
  const posts: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    if (call.url.endsWith("/chat.postMessage")) {
      posts.push(call);
      if (call.body?.blocks !== undefined) return jsonResponse({ ok: true });
      return jsonResponse({ ok: true, ts: "1700000000.000400" });
    }
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await rememberChannelOwnerSurface(harness, context, "slack", "slack:C1");
  const channel = makeChannel(runtime, fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  sockets[0]?.emitOpen();
  const decisionPromise = channel.requestApproval({
    callId: "call-87654321",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "pwd",
    surfaceId: "slack:C1",
    timeoutMs: 5_000,
  });
  await waitFor(() => posts.length >= 2);
  assert.match(String(posts[1]?.body?.text ?? ""), /回复 \/approve 87654321/);
  resolveApproval("call-87654321", false, "test");
  const decision = await decisionPromise;
  assert.equal(decision.kind, "denied");
});

test("slack accepts app_mention events and deduplicates by timestamp", async () => {
  const posts: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    if (call.url.endsWith("/chat.postMessage")) {
      posts.push(call);
      return jsonResponse({ ok: true, ts: "1700000000.000600" });
    }
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  sockets[0]?.emitOpen();
  sockets[0]?.emitMessage(JSON.stringify({
    type: "events_api",
    envelope_id: "env-a",
    payload: {
      event: {
        type: "app_mention",
        channel: "C1",
        channel_type: "channel",
        user: "U1",
        text: "hello",
        ts: "1700000000.000500",
      },
    },
  }));
  await waitFor(() => posts.length === 1);
  sockets[0]?.emitMessage(JSON.stringify({
    type: "events_api",
    envelope_id: "env-b",
    payload: {
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U1",
        text: "hello",
        ts: "1700000000.000500",
      },
    },
  }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  await channel.stop();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.body?.text, "hello from fake");
});

test("slack redacts bot and app tokens from lastError", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets, {
    botToken: "xoxb-secret-token",
    appToken: "xapp-secret-token",
  });
  await channel.start();
  await waitFor(() => sockets.length === 1);
  sockets[0]?.emitOpen();
  sockets[0]?.emitError(new Error("failed xoxb-secret-token and xapp-secret-token"));
  await channel.stop();
  const message = channel.status().lastError ?? "";
  assert.match(message, /\[REDACTED\]/);
  assert.equal(message.includes("xoxb-secret-token"), false);
  assert.equal(message.includes("xapp-secret-token"), false);
});

test("slack reconnects with bounded backoff after a socket close", async () => {
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return jsonResponse({ ok: true, user_id: "UBOT" });
    if (call.url.endsWith("/apps.connections.open")) return jsonResponse({ ok: true, url: "wss://slack.test/socket" });
    throw new Error(`unexpected slack URL ${call.url}`);
  });
  const sockets: FakeSocket[] = [];
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, sockets);
  await channel.start();
  await waitFor(() => sockets.length === 1);
  sockets[0]?.emitOpen();
  sockets[0]?.emitError(new Error("boom"));
  sockets[0]?.close();
  await waitFor(() => sockets.length === 2);
  await channel.stop();
  assert.ok(calls.filter((call) => call.url.endsWith("/apps.connections.open")).length >= 2);
  assert.ok(channel.status().flaps >= 1);
});

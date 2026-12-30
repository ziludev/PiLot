import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, resolveApproval } from "../src/core/approvals.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import { createDingTalkChannel, type DingTalkChannel } from "../src/channels/dingtalk.ts";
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
  sent: string[] = [];
  closed = false;
  terminated = false;
  private openHandler?: () => void;
  private messageHandler?: (data: string) => void;
  private closeHandler?: (code: number, reason: string) => void;
  private errorHandler?: (error: Error) => void;

  onOpen(handler: () => void): void {
    this.openHandler = handler;
  }
  onMessage(handler: (data: string) => void): void {
    this.messageHandler = handler;
  }
  onClose(handler: (code: number, reason: string) => void): void {
    this.closeHandler = handler;
  }
  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.closeHandler?.(1000, "closed");
  }
  terminate(): void {
    this.terminated = true;
    this.closeHandler?.(1006, "terminated");
  }
  triggerOpen(): void {
    this.openHandler?.();
  }
  triggerMessage(frame: unknown): void {
    this.messageHandler?.(JSON.stringify(frame));
  }
  triggerError(error: Error): void {
    this.errorHandler?.(error);
  }
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | undefined };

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
    const call: FetchCall = { url, method: init?.method ?? "GET", headers: { ...(init?.headers as Record<string, string> | undefined) }, body };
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

const TEST_SECRET = "ding-secret";
const TEST_ACCESS_TOKEN = "ding-access-token";
const WEBHOOK_SECRET = "webhook-secret-token";
let channels: DingTalkChannel[] = [];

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

type SocketHarness = { sockets: FakeSocket[]; urls: string[]; createSocket: (url: string) => SocketLike };

function socketHarness(): SocketHarness {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  return {
    sockets,
    urls,
    createSocket: (url: string) => {
      const socket = new FakeSocket();
      sockets.push(socket);
      urls.push(url);
      return socket;
    },
  };
}

function makeChannel(
  runtime: ChannelRuntime,
  fetchImpl: typeof fetch,
  createSocket: (url: string) => SocketLike,
  extra: Partial<Parameters<typeof createDingTalkChannel>[0]> = {},
): DingTalkChannel {
  const channel = createDingTalkChannel({
    runtime,
    clientId: "ding-client",
    clientSecret: TEST_SECRET,
    robotCode: "robot-test",
    apiBase: "https://dingtalk.test",
    allowedSenders: ["owner-1"],
    allowedChats: ["cid-group"],
    mentionsOnly: false,
    fetch: fetchImpl,
    createSocket,
    now: () => 1_000_000,
    retryBaseMs: 5,
    retryMaxMs: 20,
    ...extra,
  });
  channels.push(channel);
  return channel;
}

function baseFetchHandler(call: FetchCall): Response {
  if (call.url.includes("/v1.0/gateway/connections/open")) {
    return jsonResponse({ endpoint: "wss://stream.test/ws", ticket: "ticket-1" });
  }
  if (call.url.includes("/v1.0/oauth2/accessToken")) {
    return jsonResponse({ accessToken: TEST_ACCESS_TOKEN, expireIn: 7200 });
  }
  return jsonResponse({ processQueryKey: "key-1" });
}

function botMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgId: "msg-1",
    senderStaffId: "owner-1",
    conversationId: "cid-group",
    conversationType: "2",
    isInAtList: true,
    text: { content: "hello dingtalk" },
    sessionWebhook: `https://webhook.test/robot/send?access_token=${WEBHOOK_SECRET}`,
    sessionWebhookExpiredTime: 2_000_000,
    robotCode: "robot-test",
    ...overrides,
  };
}

test("dingtalk stream acknowledges ping and callbacks immediately and replies via sessionWebhook", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sockets = socketHarness();
  const webhookCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.startsWith("https://webhook.test/")) {
      webhookCalls.push(call);
      return jsonResponse({ errcode: 0, errmsg: "ok" });
    }
    return baseFetchHandler(call);
  });
  const channel = makeChannel(runtime, fakeFetch, sockets.createSocket);
  await channel.start();
  await waitFor(() => sockets.sockets.length === 1);
  assert.equal(sockets.urls[0], "wss://stream.test/ws?ticket=ticket-1");
  const socket = sockets.sockets[0];
  socket.triggerOpen();
  assert.equal(channel.status().ready, true);

  socket.triggerMessage({ type: "SYSTEM", headers: { topic: "ping", messageId: "ping-1" }, data: "{}" });
  await waitFor(() => socket.sent.length >= 1);
  const pingAck = JSON.parse(socket.sent[0]) as Record<string, unknown>;
  assert.equal(pingAck.code, 200);
  assert.deepEqual(pingAck.headers, { messageId: "ping-1", contentType: "application/json" });

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/im/bot/messages/get", messageId: "msg-1" },
    data: JSON.stringify(botMessage()),
  });
  await waitFor(() => socket.sent.length >= 2);
  const callbackAck = JSON.parse(socket.sent[1]) as Record<string, unknown>;
  assert.equal(callbackAck.code, 200);
  assert.deepEqual(callbackAck.headers, { messageId: "msg-1", contentType: "application/json" });
  await waitFor(() => webhookCalls.some((call) => JSON.stringify(call.body).includes("hello from fake")));
  const webhookBody = JSON.stringify(webhookCalls.find((call) => JSON.stringify(call.body).includes("hello from fake"))?.body);
  assert.match(webhookBody, /sampleMarkdown|markdown|text/);

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/card/instances/callback", messageId: "card-1" },
    data: "{}",
  });
  await waitFor(() => socket.sent.length >= 3);
  const cardAck = JSON.parse(socket.sent[2]) as Record<string, unknown>;
  assert.equal(cardAck.code, 200);
  assert.equal((cardAck.headers as Record<string, unknown>).messageId, "card-1");

  await channel.stop();
  assert.equal(socket.closed, true);
});

test("dingtalk falls back to OpenAPI when sessionWebhook is expired and caches OAuth token", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sockets = socketHarness();
  const oauthCalls: FetchCall[] = [];
  const openApiCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/v1.0/oauth2/accessToken")) oauthCalls.push(call);
    if (call.url.includes("/oToMessages/batchSend")) openApiCalls.push(call);
    return baseFetchHandler(call);
  });
  const channel = makeChannel(runtime, fakeFetch, sockets.createSocket);
  await channel.start();
  await waitFor(() => sockets.sockets.length === 1);
  const socket = sockets.sockets[0];
  socket.triggerOpen();

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/im/bot/messages/get", messageId: "msg-1" },
    data: JSON.stringify(botMessage({ conversationType: "1", conversationId: "cid-p2p", sessionWebhookExpiredTime: 999_999 })),
  });
  await waitFor(() => openApiCalls.length >= 1);
  assert.equal(oauthCalls.length, 1);
  assert.equal(openApiCalls[0].headers["x-acs-dingtalk-access-token"], TEST_ACCESS_TOKEN);
  assert.deepEqual(openApiCalls[0].body?.userIds, ["owner-1"]);
  assert.equal(openApiCalls[0].body?.robotCode, "robot-test");

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/im/bot/messages/get", messageId: "msg-2" },
    data: JSON.stringify(botMessage({ msgId: "msg-2", conversationType: "1", conversationId: "cid-p2p", sessionWebhookExpiredTime: 999_999 })),
  });
  await waitFor(() => openApiCalls.length >= 2);
  assert.equal(oauthCalls.length, 1);
});

test("dingtalk empty robotCode falls back to clientId on OpenAPI sends", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sockets = socketHarness();
  const openApiCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/oToMessages/batchSend")) openApiCalls.push(call);
    return baseFetchHandler(call);
  });
  const channel = makeChannel(runtime, fakeFetch, sockets.createSocket, { robotCode: "" });
  await channel.start();
  await waitFor(() => sockets.sockets.length === 1);
  const socket = sockets.sockets[0];
  socket.triggerOpen();

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/im/bot/messages/get", messageId: "msg-fallback" },
    data: JSON.stringify(
      botMessage({
        conversationType: "1",
        conversationId: "cid-p2p",
        sessionWebhook: undefined,
        sessionWebhookExpiredTime: undefined,
        robotCode: undefined,
      }),
    ),
  });
  await waitFor(() => openApiCalls.length >= 1);
  assert.equal(openApiCalls[0].body?.robotCode, "ding-client");
  await channel.stop();
});

test("dingtalk redacts secrets and tokens from outbound error strings", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sockets = socketHarness();
  const badToken = "access-secret-123";
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/v1.0/oauth2/accessToken")) {
      return jsonResponse({ accessToken: badToken, expireIn: 7200 });
    }
    if (call.url.includes("/groupMessages/send")) {
      return jsonResponse({ code: "invalid", message: `bad ${TEST_SECRET} ${badToken} ${WEBHOOK_SECRET}` }, 200);
    }
    return baseFetchHandler(call);
  });
  const channel = makeChannel(runtime, fakeFetch, sockets.createSocket);
  await channel.start();
  await waitFor(() => sockets.sockets.length === 1);
  const socket = sockets.sockets[0];
  socket.triggerOpen();

  socket.triggerMessage({
    type: "CALLBACK",
    headers: { topic: "/v1.0/im/bot/messages/get", messageId: "msg-1" },
    data: JSON.stringify(botMessage({ sessionWebhook: undefined, sessionWebhookExpiredTime: undefined })),
  });
  await waitFor(() => channel.status().lastError !== undefined);
  const lastError = channel.status().lastError ?? "";
  assert.match(lastError, /REDACTED/);
  assert.equal(lastError.includes(TEST_SECRET), false);
  assert.equal(lastError.includes(badToken), false);
});

test("dingtalk approvals fall back to markdown text commands", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sockets = socketHarness();
  const groupCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/groupMessages/send")) groupCalls.push(call);
    return baseFetchHandler(call);
  });
  const channel = makeChannel(runtime, fakeFetch, sockets.createSocket);
  await channel.start();
  await waitFor(() => sockets.sockets.length === 1);
  sockets.sockets[0].triggerOpen();
  await rememberChannelOwnerSurface(harness, context, "dingtalk", "dingtalk:cid-approval");

  const pending = channel.requestApproval({
    callId: "call-87654321",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "pwd",
    surfaceId: "dingtalk:cid-approval",
    timeoutMs: 5_000,
  });
  await waitFor(() => groupCalls.some((call) => JSON.stringify(call.body).includes("/approve 87654321")));
  const promptBody = JSON.stringify(groupCalls.find((call) => JSON.stringify(call.body).includes("/approve 87654321"))?.body);
  assert.match(promptBody, /\/deny 87654321/);

  resolveApproval("call-87654321", false, "test");
  const outcome = await pending;
  assert.equal(outcome.kind, "denied");
  await waitFor(() => groupCalls.some((call) => JSON.stringify(call.body).includes("❌ 已拒绝")));
});

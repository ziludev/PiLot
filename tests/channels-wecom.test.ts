import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, resolveApproval } from "../src/core/approvals.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import { deriveWeComAesKey, encryptWeComMessage, weComSignature } from "../src/channels/wecom-crypto.ts";
import { createWeComChannel, type WeComChannel } from "../src/channels/wecom.ts";
import type { ChannelRuntime } from "../src/channels/types.ts";

const TEST_CORP_ID = "wxcorp-test";
const TEST_TOKEN = "wecom-token";
const TEST_SECRET = "wecom-secret";
const TEST_AGENT_ID = "1000002";
const ACCESS_TOKEN = "wecom-access-token";
const ENCODING_AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const AES_KEY = deriveWeComAesKey(ENCODING_AES_KEY);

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

function fakeRuntime(harness: Harness, answer = "hello from fake"): ChannelRuntime {
  const conversation = fakeConversation();
  // @ts-expect-error test double implements only the runtime methods this pipeline uses
  return {
    harness,
    conversationFor: async () => conversation,
    conversationForThread: async () => conversation,
    answerText: async () => answer,
    turnPage: async () => undefined,
    grantSession: async () => {},
  } satisfies Partial<ChannelRuntime>;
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

async function withServer(channel: WeComChannel, fn: (base: string) => Promise<void>): Promise<void> {
  const handle = channel.handleHttp;
  if (handle === undefined) throw new Error("wecom channel has no handleHttp");
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void Promise.resolve(handle(req, res, url, url.pathname))
      .then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      })
      .catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

let channels: WeComChannel[] = [];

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

function makeChannel(runtime: ChannelRuntime, fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createWeComChannel>[0]> = {}): WeComChannel {
  const channel = createWeComChannel({
    runtime,
    corpId: TEST_CORP_ID,
    agentId: TEST_AGENT_ID,
    secret: TEST_SECRET,
    token: TEST_TOKEN,
    encodingAesKey: ENCODING_AES_KEY,
    allowedSenders: ["alice"],
    allowedChats: ["chat-group"],
    mentionsOnly: false,
    apiBase: "https://wecom.test",
    fetch: fetchImpl,
    ...extra,
  });
  channels.push(channel);
  return channel;
}

function signedQuery(encrypted: string, timestamp = "1700000000", nonce = "nonce-1"): string {
  const signature = weComSignature(TEST_TOKEN, timestamp, nonce, encrypted);
  return new URLSearchParams({ msg_signature: signature, timestamp, nonce }).toString();
}

function envelopeFor(innerXml: string, timestamp = "1700000000", nonce = "nonce-1") {
  const encrypted = encryptWeComMessage(innerXml, AES_KEY, TEST_CORP_ID);
  const xml = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt><AgentID><![CDATA[${TEST_AGENT_ID}]]></AgentID></xml>`;
  return { encrypted, xml, query: signedQuery(encrypted, timestamp, nonce) };
}

function callbackXml(overrides: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    ToUserName: TEST_CORP_ID,
    FromUserName: "alice",
    CreateTime: "1700000000",
    MsgType: "text",
    Content: "hello wecom",
    MsgId: "wecom-msg-1",
    AgentID: TEST_AGENT_ID,
    ...overrides,
  };
  return `<xml>${Object.entries(values).map(([key, value]) => `<${key}><![CDATA[${value}]]></${key}>`).join("")}</xml>`;
}

test("wecom GET verify decrypts echostr and rejects bad signatures", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const fetchImpl = (async () => {
    throw new Error("GET verify must not call the WeCom API");
  }) as typeof fetch;
  const channel = makeChannel(runtime, fetchImpl);
  await channel.start();
  const challenge = "echo-challenge-123";
  const encrypted = encryptWeComMessage(challenge, AES_KEY, TEST_CORP_ID);
  const query = signedQuery(encrypted, "1700000000", "nonce-get");
  const badQuery = new URLSearchParams({ msg_signature: "bad-signature", timestamp: "1700000000", nonce: "nonce-get", echostr: encrypted }).toString();

  await withServer(channel, async (base) => {
    const ok = await fetch(`${base}/channels/wecom/callback?${query}&echostr=${encodeURIComponent(encrypted)}`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), challenge);

    const bad = await fetch(`${base}/channels/wecom/callback?${badQuery}`);
    assert.equal(bad.status, 401);

    const missing = await fetch(`${base}/channels/wecom/callback?timestamp=1&nonce=2`);
    assert.equal(missing.status, 400);
  });
});

test("wecom POST verifies encrypted XML, replies 200 immediately, and sends the pipeline answer asynchronously", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sendCalls: FetchCall[] = [];
  const tokenCalls: FetchCall[] = [];
  let releaseToken: () => void = () => {};
  const tokenGate = new Promise<void>((resolve) => {
    releaseToken = resolve;
  });
  const { fetch: fakeFetch } = makeFetch(async (call) => {
    if (call.url.includes("/cgi-bin/gettoken")) {
      tokenCalls.push(call);
      await tokenGate;
      return jsonResponse({ errcode: 0, errmsg: "ok", access_token: ACCESS_TOKEN, expires_in: 7200 });
    }
    if (call.url.includes("/cgi-bin/message/send")) {
      sendCalls.push(call);
      return jsonResponse({ errcode: 0, errmsg: "ok" });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  const channel = makeChannel(runtime, fakeFetch);
  await channel.start();
  const envelope = envelopeFor(callbackXml());

  await withServer(channel, async (base) => {
    const response = await fetch(`${base}/channels/wecom/callback?${envelope.query}`, {
      method: "POST",
      headers: { "content-type": "text/xml" },
      body: envelope.xml,
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "success");
    assert.equal(sendCalls.length, 0);

    releaseToken();
    await waitFor(() => sendCalls.some((call) => JSON.stringify(call.body).includes("hello from fake")));
    assert.equal(tokenCalls.length, 1);
    assert.equal(new URL(tokenCalls[0].url).searchParams.get("corpid"), TEST_CORP_ID);
    assert.equal(new URL(tokenCalls[0].url).searchParams.get("corpsecret"), TEST_SECRET);
    const body = sendCalls.find((call) => JSON.stringify(call.body).includes("hello from fake"))?.body;
    assert.equal(body?.touser, "alice");
    assert.equal(body?.msgtype, "text");
    assert.equal(body?.agentid, 1000002);
    assert.deepEqual(body?.text, { content: "hello from fake" });
  });
});

test("wecom POST rejects tampered signature and wrong CorpID payloads", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const fetchImpl = (async () => jsonResponse({ errcode: 0, access_token: ACCESS_TOKEN, expires_in: 7200 })) as typeof fetch;
  const channel = makeChannel(runtime, fetchImpl);
  await channel.start();
  const envelope = envelopeFor(callbackXml());

  await withServer(channel, async (base) => {
    const bad = await fetch(`${base}/channels/wecom/callback?${new URLSearchParams({ msg_signature: "bad", timestamp: "1700000000", nonce: "nonce-1" }).toString()}`, {
      method: "POST",
      headers: { "content-type": "text/xml" },
      body: envelope.xml,
    });
    assert.equal(bad.status, 401);

    const wrongCorpInner = envelopeFor(callbackXml({ ToUserName: "wxcorp-other" }));
    const wrongKey = encryptWeComMessage(wrongCorpInner.xml, AES_KEY, "wxcorp-other");
    const wrongXml = `<xml><Encrypt><![CDATA[${wrongKey}]]></Encrypt></xml>`;
    const wrong = await fetch(`${base}/channels/wecom/callback?${signedQuery(wrongKey)}`, {
      method: "POST",
      headers: { "content-type": "text/xml" },
      body: wrongXml,
    });
    assert.equal(wrong.status, 400);
  });
});

test("wecom chunks long UTF-8 replies at 2048 bytes per message/send", async () => {
  const harness = fakeHarness();
  const answer = `${"汉".repeat(700)}${"😀".repeat(400)}`;
  const runtime = fakeRuntime(harness, answer);
  const sendCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/cgi-bin/gettoken")) {
      return jsonResponse({ errcode: 0, access_token: ACCESS_TOKEN, expires_in: 7200 });
    }
    if (call.url.includes("/cgi-bin/message/send")) {
      sendCalls.push(call);
      return jsonResponse({ errcode: 0, errmsg: "ok" });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  const channel = makeChannel(runtime, fakeFetch);
  await channel.start();
  const envelope = envelopeFor(callbackXml({ MsgId: "wecom-msg-long" }));

  await withServer(channel, async (base) => {
    const response = await fetch(`${base}/channels/wecom/callback?${envelope.query}`, {
      method: "POST",
      headers: { "content-type": "text/xml" },
      body: envelope.xml,
    });
    assert.equal(response.status, 200);
    await waitFor(() => {
      const contents = sendCalls.map((call) => {
        const text = call.body?.text;
        return typeof text === "object" && text !== null && "content" in text && typeof text.content === "string" ? text.content : "";
      });
      return contents.join("") === answer;
    });
    const contents = sendCalls.map((call) => {
      const text = call.body?.text;
      return typeof text === "object" && text !== null && "content" in text && typeof text.content === "string" ? text.content : "";
    });
    assert.ok(sendCalls.length >= 2);
    assert.equal(contents.join(""), answer);
    for (const content of contents) {
      assert.ok(Buffer.byteLength(content, "utf8") <= 2048);
    }
  });
});

test("wecom approvals fall back to text commands and resolve denied", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const sendCalls: FetchCall[] = [];
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/cgi-bin/gettoken")) {
      return jsonResponse({ errcode: 0, access_token: ACCESS_TOKEN, expires_in: 7200 });
    }
    if (call.url.includes("/cgi-bin/message/send")) {
      sendCalls.push(call);
      return jsonResponse({ errcode: 0, errmsg: "ok" });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  const channel = makeChannel(runtime, fakeFetch);
  await channel.start();
  await rememberChannelOwnerSurface(harness, context, "wecom", "wecom:alice");

  const pending = channel.requestApproval({
    callId: "call-87654321",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "pwd",
    surfaceId: "wecom:alice",
    timeoutMs: 5_000,
  });
  await waitFor(() => sendCalls.some((call) => JSON.stringify(call.body).includes("/approve 87654321")));
  const promptBody = JSON.stringify(sendCalls.find((call) => JSON.stringify(call.body).includes("/approve 87654321"))?.body);
  assert.match(promptBody, /\/deny 87654321/);

  resolveApproval("call-87654321", false, "test");
  const outcome = await pending;
  assert.equal(outcome.kind, "denied");
  await waitFor(() => sendCalls.some((call) => JSON.stringify(call.body).includes("❌ 已拒绝")));
});

test("wecom redacts secrets and access tokens from outbound error strings", async () => {
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  const { fetch: fakeFetch } = makeFetch((call) => {
    if (call.url.includes("/cgi-bin/gettoken")) {
      return jsonResponse({ errcode: 0, errmsg: "ok", access_token: ACCESS_TOKEN, expires_in: 7200 });
    }
    if (call.url.includes("/cgi-bin/message/send")) {
      return jsonResponse({ errcode: 40001, errmsg: `bad ${TEST_SECRET} ${TEST_TOKEN} ${ACCESS_TOKEN}` });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
  const channel = makeChannel(runtime, fakeFetch);
  await channel.start();
  await rememberChannelOwnerSurface(harness, context, "wecom", "wecom:alice");
  const pending = channel.requestApproval({
    callId: "call-12345678",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "pwd",
    surfaceId: "wecom:alice",
    timeoutMs: 5_000,
  });
  await waitFor(() => channel.status().lastError !== undefined);
  const lastError = channel.status().lastError ?? "";
  assert.match(lastError, /REDACTED/);
  assert.equal(lastError.includes(TEST_SECRET), false);
  assert.equal(lastError.includes(TEST_TOKEN), false);
  assert.equal(lastError.includes(ACCESS_TOKEN), false);
  resolveApproval("call-12345678", false, "test");
  await pending;
});

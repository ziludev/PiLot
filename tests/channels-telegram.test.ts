import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, resolveApproval } from "../src/core/approvals.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues } from "../src/core/turn-queue.ts";
import { context } from "../src/runtime-types.ts";
import { setChatLevel } from "../src/core/access.ts";
import { rememberChannelOwnerSurface } from "../src/channels/owners.ts";
import { createTelegramChannel, type TelegramChannel } from "../src/channels/telegram.ts";
import type { ChannelRuntime } from "../src/channels/types.ts";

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

type FetchCall = { url: string; method: string; body: Record<string, unknown> | undefined };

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
    const call: FetchCall = { url, method: init?.method ?? "GET", body };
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

let channels: TelegramChannel[] = [];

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

function makeChannel(runtime: ChannelRuntime, fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createTelegramChannel>[0]> = {}): TelegramChannel {
  const channel = createTelegramChannel({
    runtime,
    token: "test-token",
    apiBase: "https://telegram.test",
    allowedSenders: ["42"],
    allowedChats: ["-100"],
    botUsername: "testbot",
    fetch: fetchImpl,
    retryBaseMs: 5,
    retryMaxMs: 20,
    ...extra,
  });
  channels.push(channel);
  return channel;
}

test("telegram polls updates, downloads photos, uses forum threads, and answers", async () => {
  const pending: unknown[] = [
    {
      update_id: 1,
      message: {
        message_id: 10,
        message_thread_id: 7,
        chat: { id: -100, type: "supergroup", title: "group" },
        from: { id: 42, is_bot: false },
        text: "@testbot hello",
        entities: [{ type: "mention", offset: 0, length: 8 }],
        photo: [{ file_id: "small" }, { file_id: "large" }],
      },
    },
  ];
  const sent: FetchCall[] = [];
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/getUpdates")) return jsonResponse({ ok: true, result: pending.splice(0) });
    if (call.url.endsWith("/getFile")) return jsonResponse({ ok: true, result: { file_id: "large", file_path: "photos/p.jpg", mime_type: "image/jpeg" } });
    if (call.url.endsWith("/sendMessage")) {
      sent.push(call);
      return jsonResponse({ ok: true, result: { message_id: 88 } });
    }
    if (call.url.endsWith("/photos/p.jpg")) return new Response(Buffer.from("jpeg-bytes"), { status: 200 });
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const runtime = fakeRuntime(fakeHarness());
  const channel = makeChannel(runtime, fetchImpl);
  await channel.start();
  await waitFor(() => sent.length === 1);
  await channel.stop();
  assert.equal(sent[0]?.body?.chat_id, "-100");
  assert.equal(sent[0]?.body?.message_thread_id, 7);
  assert.equal(sent[0]?.body?.text, "hello from fake");
  assert.ok(calls.some((call) => call.url.endsWith("/getFile")));
  assert.ok(calls.some((call) => call.url.endsWith("/file/bottest-token/photos/p.jpg")));
});

test("telegram chunks long notifications at 4096 characters", async () => {
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/sendMessage")) return jsonResponse({ ok: true, result: { message_id: 1 } });
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl);
  await channel.notify("tg:42", "x".repeat(9_000));
  const texts = calls.map((call) => String(call.body?.text ?? ""));
  assert.equal(texts.length, 3);
  assert.ok(texts.every((text) => text.length <= 4096));
  assert.equal(texts.join("").length, 9_000);
});

test("telegram approval buttons resolve owner clicks and settle the message", async () => {
  const pending: unknown[] = [];
  const messages: FetchCall[] = [];
  const edits: FetchCall[] = [];
  const answers: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/getUpdates")) return jsonResponse({ ok: true, result: pending.splice(0) });
    if (call.url.endsWith("/sendMessage")) {
      messages.push(call);
      return jsonResponse({ ok: true, result: { message_id: 77 } });
    }
    if (call.url.endsWith("/editMessageText")) {
      edits.push(call);
      return jsonResponse({ ok: true, result: true });
    }
    if (call.url.endsWith("/answerCallbackQuery")) {
      answers.push(call);
      return jsonResponse({ ok: true, result: true });
    }
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await rememberChannelOwnerSurface(harness, context, "telegram", "tg:42");
  const channel = makeChannel(runtime, fetchImpl);
  await channel.start();
  const decisionPromise = channel.requestApproval({
    callId: "call-12345678",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "ls",
    surfaceId: "tg:42",
    timeoutMs: 5_000,
  });
  await waitFor(() => messages.length === 1);
  const markup = messages[0]?.body?.reply_markup as { inline_keyboard: { callback_data: string }[][] } | undefined;
  const approveData = markup?.inline_keyboard[0]?.[0]?.callback_data;
  assert.equal(approveData, "apr:approve:12345678");
  pending.push({
    update_id: 2,
    callback_query: {
      id: "cb-1",
      from: { id: 42 },
      data: approveData,
      message: { message_id: 77, chat: { id: 42, type: "private" } },
    },
  });
  const decision = await decisionPromise;
  assert.equal(decision.kind, "approved");
  assert.equal(decision.by, "telegram:42");
  await waitFor(() => edits.length === 1);
  assert.equal(edits[0]?.body?.message_id, 77);
  assert.ok(answers.length >= 1);
});

test("telegram approval falls back to text when sendPrompt cannot create a message", async () => {
  const messages: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/sendMessage")) {
      messages.push(call);
      if (call.body?.reply_markup !== undefined) return jsonResponse({ ok: true, result: {} });
      return jsonResponse({ ok: true, result: { message_id: 5 } });
    }
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await rememberChannelOwnerSurface(harness, context, "telegram", "tg:42");
  const channel = makeChannel(runtime, fetchImpl);
  const decisionPromise = channel.requestApproval({
    callId: "call-87654321",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "pwd",
    surfaceId: "tg:42",
    timeoutMs: 5_000,
  });
  await waitFor(() => messages.length >= 2);
  assert.equal(messages[0]?.body?.reply_markup === undefined, false);
  assert.match(String(messages[1]?.body?.text ?? ""), /回复 \/approve 87654321/);
  resolveApproval("call-87654321", false, "test");
  const decision = await decisionPromise;
  assert.equal(decision.kind, "denied");
});

test("telegram ignores emails and other bot mentions when mentionsOnly is on", async () => {
  const pending: unknown[] = [];
  const sent: FetchCall[] = [];
  let polls = 0;
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/getMe")) return jsonResponse({ ok: true, result: { id: 99, username: "testbot" } });
    if (call.url.endsWith("/getUpdates")) {
      polls += 1;
      return jsonResponse({ ok: true, result: pending.splice(0) });
    }
    if (call.url.endsWith("/sendMessage")) {
      sent.push(call);
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  pending.push({
    update_id: 1,
    message: {
      message_id: 1,
      chat: { id: -100, type: "supergroup" },
      from: { id: 42, is_bot: false },
      text: "user@example.com @other_bot hello",
      entities: [{ type: "mention", offset: 17, length: 10 }],
    },
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, { botUsername: undefined, mentionsOnly: true });
  await channel.start();
  await waitFor(() => polls >= 2);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await channel.stop();
  assert.ok(calls.some((call) => call.url.endsWith("/getMe")));
  assert.equal(sent.length, 0);
});

test("telegram thread replies inherit an opened group's access level", async () => {
  const pending: unknown[] = [];
  const sent: FetchCall[] = [];
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/getUpdates")) return jsonResponse({ ok: true, result: pending.splice(0) });
    if (call.url.endsWith("/sendMessage")) {
      sent.push(call);
      return jsonResponse({ ok: true, result: { message_id: 9 } });
    }
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const harness = fakeHarness();
  const runtime = fakeRuntime(harness);
  await setChatLevel(harness, context, "tg:-100", "group");
  const channel = makeChannel(runtime, fetchImpl, { allowedChats: [], allowedSenders: ["42"] });
  pending.push({
    update_id: 1,
    message: {
      message_id: 2,
      message_thread_id: 7,
      chat: { id: -100, type: "supergroup" },
      from: { id: 43, is_bot: false },
      text: "@testbot hello",
      entities: [{ type: "mention", offset: 0, length: 8 }],
    },
  });
  await channel.start();
  await waitFor(() => sent.length === 1);
  await channel.stop();
  assert.equal(sent[0]?.body?.chat_id, "-100");
  assert.equal(sent[0]?.body?.message_thread_id, 7);
  assert.equal(sent[0]?.body?.text, "hello from fake");
});

test("telegram redacts bot token from lastError", async () => {
  const { fetch: fetchImpl } = makeFetch((call) => {
    if (call.url.endsWith("/getUpdates")) throw new Error(`failed https://telegram.test/bottelegram-secret-token/getUpdates`);
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, { token: "telegram-secret-token" });
  await channel.start();
  await waitFor(() => channel.status().lastError !== undefined);
  await channel.stop();
  const message = channel.status().lastError ?? "";
  assert.match(message, /\[REDACTED\]/);
  assert.equal(message.includes("telegram-secret-token"), false);
});

test("telegram backs off and retries failed getUpdates calls", async () => {
  let failures = 0;
  const { fetch: fetchImpl, calls } = makeFetch((call) => {
    if (call.url.endsWith("/getUpdates")) {
      failures += 1;
      if (failures === 1) return jsonResponse({ ok: false, description: "temporary outage" }, 502);
      return jsonResponse({ ok: true, result: [] });
    }
    throw new Error(`unexpected telegram URL ${call.url}`);
  });
  const channel = makeChannel(fakeRuntime(fakeHarness()), fetchImpl, { retryBaseMs: 5, retryMaxMs: 10 });
  await channel.start();
  await waitFor(() => calls.filter((call) => call.url.endsWith("/getUpdates")).length >= 2);
  await channel.stop();
  assert.ok(channel.status().flaps >= 1);
  assert.match(channel.status().lastError ?? "", /temporary outage/);
});

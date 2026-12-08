import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { drainGateway, gatewayClient, gatewayInFlight, GatewayError, retryTransient, type FeishuIm } from "../src/feishu-gw.ts";

/** A stand-in for feishu-gw: every call is recorded, the answer is whatever the test wants. */
async function fakeGateway(
  answer: (request: { method: string; path: string; body: string; token: string }) => { status: number; body: unknown; raw?: Buffer },
): Promise<{ im: FeishuIm; calls: Array<{ method: string; path: string; body: string; token: string }>; server: Server; url: string }> {
  const calls: Array<{ method: string; path: string; body: string; token: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const call = {
      method: request.method ?? "GET",
      path: request.url ?? "/",
      body: Buffer.concat(chunks).toString("utf8"),
      token: request.headers["x-pilot-token"] as string ?? "",
    };
    calls.push(call);
    const reply = answer(call);
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(reply.raw ?? JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = typeof address === "object" && address !== null ? `http://127.0.0.1:${address.port}` : "";
  return { im: gatewayClient({ url, token: "secret" }), calls, server, url };
}

/** Time the drain without waiting in real time: sleep advances the same clock `now` reads. */
const fakeClock = (): { now: () => number; sleep: (ms: number) => Promise<void> } => {
  let at = 0;
  return { now: () => at, sleep: async (ms: number) => {
    at += ms;
  } };
};

const close = async (server: Server): Promise<void> => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

test("create sends the chat, type and content the SDK would have sent", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { messageId: "om_1" } }));
  try {
    const response = await gateway.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "hi" }) },
    });
    assert.equal(response.code, 0);
    assert.equal(response.data?.message_id, "om_1");
    const [call] = gateway.calls;
    assert.equal(call?.method, "POST");
    assert.equal(call?.path, "/v1/message");
    assert.equal(call?.token, "secret");
    assert.deepEqual(JSON.parse(call?.body ?? "{}"), {
      chatId: "oc_chat",
      receiveIdType: "chat_id",
      msgType: "text",
      content: JSON.stringify({ text: "hi" }),
    });
  } finally {
    await close(gateway.server);
  }
});

// The owner's DM is reachable by open_id before the bot has ever seen a message from them, which
// is what lets "may I open this group?" be asked on day one.
test("a DM addressed by open_id carries that receive id type through", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { messageId: "om_dm" } }));
  try {
    await gateway.im.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: "ou_owner", msg_type: "interactive", content: "{}" },
    });
    const [call] = gateway.calls;
    assert.deepEqual(JSON.parse(call?.body ?? "{}"), {
      chatId: "ou_owner",
      receiveIdType: "open_id",
      msgType: "interactive",
      content: "{}",
    });
  } finally {
    await close(gateway.server);
  }
});

test("a thread reply carries reply_in_thread through to the gateway", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { messageId: "om_2" } }));
  try {
    await gateway.im.message.reply({
      path: { message_id: "om_1" },
      data: { msg_type: "interactive", content: "{}", reply_in_thread: true },
    });
    assert.deepEqual(JSON.parse(gateway.calls[0]?.body ?? "{}"), {
      messageId: "om_1",
      msgType: "interactive",
      content: "{}",
      inThread: true,
    });
  } finally {
    await close(gateway.server);
  }
});

test("patch reports success with code 0 so a failing card is the only thing that throws", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { ok: true } }));
  try {
    const response = await gateway.im.message.patch({ path: { message_id: "om_9" }, data: { content: "{}" } });
    assert.equal(response.code, 0);
    assert.equal(gateway.calls[0]?.method, "PATCH");
    assert.equal(gateway.calls[0]?.path, "/v1/message/om_9");
  } finally {
    await close(gateway.server);
  }
});

test("Feishu's own failure code survives the gateway so logs still say why", async () => {
  const gateway = await fakeGateway(() => ({
    status: 502,
    body: { error: { code: "feishu_api", message: "patch failed: feishu 230001: invalid card", feishuCode: 230001, feishuMsg: "invalid card" } },
  }));
  try {
    await assert.rejects(
      gateway.im.message.patch({ path: { message_id: "om_9" }, data: { content: "{}" } }),
      (error: unknown) => {
        assert.ok(error instanceof GatewayError);
        assert.equal(error.code, 230001);
        assert.match(error.message, /invalid card/);
        return true;
      },
    );
  } finally {
    await close(gateway.server);
  }
});

test("a token mismatch fails loudly instead of silently posting nothing", async () => {
  const gateway = await fakeGateway(() => ({ status: 401, body: { error: { code: "unauthorized", message: "bad token" } } }));
  try {
    await assert.rejects(gateway.im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: "oc", msg_type: "text", content: "{}" } }), /bad token/);
  } finally {
    await close(gateway.server);
  }
});

test("sender lookup lands where the quoted-message check reads it", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { openId: "", appId: "cli_abc", senderType: "app" } }));
  try {
    const response = await gateway.im.message.get({ path: { message_id: "om_3" } });
    const sender = response.data?.items?.[0]?.sender;
    assert.equal(sender?.id, "cli_abc");
    assert.equal(sender?.sender_type, "app");
  } finally {
    await close(gateway.server);
  }
});

test("a download comes back as one readable stream, so the caller's copy path is unchanged", async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const gateway = await fakeGateway(() => ({ status: 200, body: {}, raw: bytes }));
  try {
    const resource = await gateway.im.messageResource.get({
      path: { message_id: "om_4", file_key: "file_v2" },
      params: { type: "image" },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of resource.getReadableStream?.() ?? []) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    assert.match(gateway.calls[0]?.path ?? "", /fileKey=file_v2&type=image/);
  } finally {
    await close(gateway.server);
  }
});

test("a reaction is placed with the emoji name and comes back under the SDK's key", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { reactionId: "rk_1" } }));
  try {
    const response = await gateway.im.messageReaction.create({
      path: { message_id: "om_7" },
      data: { reaction_type: { emoji_type: "OnIt" } },
    });
    // The turn loop removes the mark by id, so the id must survive the trip back.
    assert.equal(response.data?.reaction_id, "rk_1");
    assert.equal(gateway.calls[0]?.method, "POST");
    assert.equal(gateway.calls[0]?.path, "/v1/message/om_7/reaction");
    assert.deepEqual(JSON.parse(gateway.calls[0]?.body ?? "{}"), { emoji: "OnIt" });
  } finally {
    await close(gateway.server);
  }
});

test("removing a reaction puts the id in the path, where Feishu wants it", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { ok: true } }));
  try {
    const response = await gateway.im.messageReaction.delete({ path: { message_id: "om_7", reaction_id: "rk_1" } });
    assert.equal(response.code, 0);
    assert.equal(gateway.calls[0]?.method, "DELETE");
    assert.equal(gateway.calls[0]?.path, "/v1/message/om_7/reaction/rk_1");
  } finally {
    await close(gateway.server);
  }
});

test("bot identity comes from the gateway, since it holds the credentials", async () => {
  const gateway = await fakeGateway(() => ({ status: 200, body: { openId: "ou_bot", name: "PiLot" } }));
  try {
    assert.equal(await gateway.im.botOpenId(), "ou_bot");
  } finally {
    await close(gateway.server);
  }
});

// 2026-12-03 17:18: the watchdog kicked a gateway that was mid-answer and three replies (99991663 /
// 2200 / TimeoutError) never reached Alex. These four tests pin the two halves of the fix: the kick
// waits for the wire to go quiet, and a transient refusal gets one more send.

test("a call is counted while the gateway has not answered yet", async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (_request, response) => {
    await held;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ messageId: "om_1" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = typeof address === "object" && address !== null ? `http://127.0.0.1:${address.port}` : "";
  const before = gatewayInFlight();
  try {
    const im = gatewayClient({ url, token: "" });
    const pending = im.message.reply({ path: { message_id: "om_1" }, data: { msg_type: "text", content: "{}" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gatewayInFlight(), before + 1);
    release?.();
    await pending;
    assert.equal(gatewayInFlight(), before);
  } finally {
    await close(server);
  }
});

test("draining on an idle gateway only waits the quiet window, so a restart is not delayed", async () => {
  const clock = fakeClock();
  const result = await drainGateway({ pending: () => 0, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(result, { drained: true, waitedMs: 500, pending: 0 });
});

test("draining waits for the in-flight answers, then for a quiet window", async () => {
  const clock = fakeClock();
  const pending = [2, 2, 1, 0, 0, 0, 0];
  let index = 0;
  const result = await drainGateway({
    pending: () => pending[Math.min(index++, pending.length - 1)] ?? 0,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 100,
    quietMs: 500,
  });
  assert.equal(result.drained, true);
  assert.equal(result.pending, 0);
  // 300ms of answers, then the 500ms quiet window.
  assert.equal(result.waitedMs, 700);
});

test("draining gives up so a dead gateway still gets restarted", async () => {
  const clock = fakeClock();
  const result = await drainGateway({
    pending: () => 3,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 100,
    timeoutMs: 300,
  });
  assert.deepEqual(result, { drained: false, waitedMs: 300, pending: 3 });
});

test("a transient refusal is sent once more; a withdrawal is not", async () => {
  const clock = fakeClock();
  let attempts = 0;
  const delivered = await retryTransient(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new GatewayError(502, { feishuCode: 99991663, message: "invalid token" });
      return "om_1";
    },
    { sleep: clock.sleep },
  );
  assert.equal(delivered, "om_1");
  assert.equal(attempts, 2);

  let withdrawn = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        withdrawn += 1;
        throw new GatewayError(502, { feishuCode: 230011, message: "withdrawn" });
      },
      { sleep: clock.sleep },
    ),
  );
  assert.equal(withdrawn, 1);
});

test("a refusal that proves nothing was delivered is sent again, an ambiguous one is not", async () => {
  let attempts = 0;
  const delivered = await retryTransient(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new GatewayError(502, {
          message: 'reply failed: Post "https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply": net/http: TLS handshake timeout',
        });
      }
      return "om_1";
    },
    { sleep: async () => {} },
  );
  assert.equal(delivered, "om_1", "the handshake never finished, so a second send cannot double-post");
  assert.equal(attempts, 2);

  // EOF broke an open connection: Feishu may already have it, so this stays final.
  let ambiguous = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        ambiguous += 1;
        throw new GatewayError(502, {
          message: 'reply failed: Post "https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply": EOF',
        });
      },
      { sleep: async () => {} },
    ),
  );
  assert.equal(ambiguous, 1);
});

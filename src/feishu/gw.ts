/**
 * The bridge's view of `feishu-gw`: a local HTTP service that owns the Feishu long connection and
 * the app credentials.
 *
 * Two things make this worth a module instead of a few fetch calls at the call sites. First, the
 * response shape: the rest of `feishu.ts` reads `{code, msg, data}` straight off the SDK, and the
 * gateway answers in the same shape (Feishu's own `code`/`msg`, unwrapped from the envelope the
 * gateway returns), so switching transports does not touch error handling anywhere. Second, the
 * timeout: a gateway that hangs must look like a failed call, not a stuck turn.
 */

/** Feishu's own answer, in the shape the SDK returns it: `code === 0` is success. */
export type ImResponse = {
  code: number;
  msg: string;
  // Whatever Feishu put in `data`. Narrowing it here would only push casts into the call sites that
  // read ten different fields off it (message list, thread digest, quoted sender).
  data?: any;
};

export type FeishuIm = {
  message: {
    create(input: {
      // chat_id posts into a chat; open_id reaches that person's DM, which is how the owner is
      // asked something before the bot has ever seen a message from them.
      params: { receive_id_type: "chat_id" | "open_id" };
      data: { receive_id: string; msg_type: string; content: string };
    }): Promise<ImResponse>;
    reply(input: {
      path: { message_id: string };
      data: { msg_type: string; content: string; reply_in_thread?: boolean };
    }): Promise<ImResponse>;
    patch(input: { path: { message_id: string }; data: { content: string } }): Promise<ImResponse>;
    get(input: { path: { message_id: string } }): Promise<ImResponse>;
  };
  messageResource: {
    get(input: {
      path: { message_id: string; file_key: string };
      params: { type: string };
    }): Promise<{ getReadableStream?: () => AsyncIterable<Buffer> }>;
  };
  // The app's own emoji mark on a message: Feishu has no "replace", so settling is a delete and a
  // create. `reaction_id` is the handle the delete needs.
  messageReaction: {
    create(input: {
      path: { message_id: string };
      data: { reaction_type: { emoji_type: string } };
    }): Promise<ImResponse>;
    delete(input: { path: { message_id: string; reaction_id: string } }): Promise<ImResponse>;
  };
  cardkit?: {
    create(cardJson: string): Promise<string>;
    streamContent(cardId: string, elementId: string, content: string, sequence: number, uuid?: string): Promise<void>;
    update(cardId: string, cardJson: string, sequence: number, uuid?: string): Promise<void>;
    settings(cardId: string, settingsJson: string, sequence: number, uuid?: string): Promise<void>;
  };
  botOpenId(): Promise<string | undefined>;
};

const OPERATION_TIMEOUT_MS = 15_000;
// An attachment can be a 30MB file on a slow link; the read is bounded by bytes, not by a deadline
// that would abort a download that is making progress.
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Calls currently on the wire. A restart that lands in this window loses the answer. */
let inFlight = 0;

export function gatewayInFlight(): number {
  return inFlight;
}

export type DrainResult = { drained: boolean; waitedMs: number; pending: number };

/**
 * Wait until the gateway has been quiet for `quietMs`, or give up at `timeoutMs`.
 *
 * The watchdog restarts a gateway that stopped answering; on 2026-12-03 17:18 that kick landed in
 * the middle of three replies (99991663 / 2200 / TimeoutError) and the answers never arrived.
 * Draining first turns "restart" into "restart after the in-flight answer is out the door". An
 * already-dead gateway holds no calls, so this returns at once when the restart is truly urgent.
 */
export async function drainGateway(
  options: {
    timeoutMs?: number;
    quietMs?: number;
    pollMs?: number;
    pending?: () => number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<DrainResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const quietMs = options.quietMs ?? 500;
  const pollMs = options.pollMs ?? 100;
  const pending = options.pending ?? gatewayInFlight;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const started = now();
  let quietSince = started;
  for (;;) {
    const open = pending();
    if (open > 0) quietSince = now();
    else if (now() - quietSince >= quietMs) return { drained: true, waitedMs: now() - started, pending: 0 };
    if (now() - started >= timeoutMs) return { drained: false, waitedMs: now() - started, pending: open };
    await sleep(pollMs);
  }
}

export function gatewayEndpoint(): { url: string; token: string } {
  return {
    url: (process.env.FEISHU_GW_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, ""),
    token: process.env.FEISHU_GW_TOKEN ?? "",
  };
}

type Envelope = { code?: number; message?: string; feishuCode?: number; feishuMsg?: string };

export const TRANSIENT_GATEWAY_CODES: ReadonlySet<number> = new Set([2200, 99991663]);

/**
 * Failures that prove Feishu never took the request: the TLS handshake never finished, or TCP never
 * opened. Those are the only transport errors worth a second send — nothing was delivered, so there
 * is nothing to double.
 *
 * `reply failed: Post "…": net/http: TLS handshake timeout` cost a finished answer on 12-07 20:59
 * (a final `handler failed`, nothing held). `EOF` in the same shape is deliberately *not* here: the
 * connection was open when it broke, so Feishu may have the message already.
 */
const NEVER_DELIVERED = /TLS handshake timeout|dial tcp|connection refused|no such host/i;

/**
 * Send once more when the gateway refused for a reason that means "nothing was delivered": a
 * restarting gateway answers `2200 Internal Error` or `99991663 Invalid access token` for a few
 * hundred milliseconds. Those three lost answers on 2026-12-03 were all this shape. Any other
 * failure is final — a second attempt would either double-post or fail the same way.
 */
export async function retryTransient<T>(
  send: () => Promise<T>,
  options: { delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const delayMs = options.delayMs ?? 800;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    return await send();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const restarting = typeof code === "number" && TRANSIENT_GATEWAY_CODES.has(code);
    const neverDelivered = NEVER_DELIVERED.test((error as Error | undefined)?.message ?? "");
    if (!restarting && !neverDelivered) throw error;
    await sleep(delayMs);
    return await send();
  }
}

/** A refusal or an error from the gateway, carrying Feishu's words when it has them. */
export class GatewayError extends Error {
  readonly status: number;
  readonly code: number;

  constructor(status: number, body: Envelope) {
    super(body.message ?? `gateway answered ${status}`);
    this.name = "GatewayError";
    this.status = status;
    this.code = body.feishuCode ?? -1;
  }
}

export function gatewayClient(endpoint: { url: string; token: string } = gatewayEndpoint()): FeishuIm {
  const call = async (method: string, path: string, body?: unknown, timeout = OPERATION_TIMEOUT_MS): Promise<Response> => {
    inFlight += 1;
    try {
      const response = await fetch(endpoint.url + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(endpoint.token.length > 0 ? { "x-pilot-token": endpoint.token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      // Read the body before releasing inFlight: shutdown drain must wait for the response body too.
      const bytes = await response.arrayBuffer();
      const text = new TextDecoder().decode(bytes);
      if (!response.ok) {
        let parsed: { error?: Envelope } = {};
        try {
          parsed = JSON.parse(text) as { error?: Envelope };
        } catch (error: unknown) {
          // non-JSON error body: fall through with an empty envelope
          void error;
        }
        // A 401 means the two sides disagree about FEISHU_GW_TOKEN, which no retry fixes.
        throw new GatewayError(response.status, parsed.error ?? {});
      }
      return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
    } finally {
      inFlight -= 1;
    }
  };

  // The gateway speaks camelCase; the SDK's callers all read `data.message_id`.
  const messageIdOf = (body: unknown): ImResponse["data"] => ({
    message_id: (body as { messageId?: string }).messageId,
  });

  /** Feishu's failure and the gateway's are the same thing to a caller: a non-zero code. */
  const operation = async (method: string, path: string, body?: unknown): Promise<ImResponse> => {
    const response = await call(method, path, body);
    return (await response.json()) as ImResponse;
  };

  return {
    message: {
      async create(input) {
        const uuid = (input.data as { uuid?: string }).uuid;
        const answer = await call("POST", "/v1/message", {
          chatId: input.data.receive_id,
          receiveIdType: input.params.receive_id_type,
          msgType: input.data.msg_type,
          content: input.data.content,
          ...(uuid !== undefined && uuid !== "" ? { uuid } : {}),
        });
        return { code: 0, msg: "success", data: messageIdOf(await answer.json()) };
      },
      async reply(input) {
        const uuid = (input.data as { uuid?: string }).uuid;
        const answer = await call("POST", "/v1/reply", {
          messageId: input.path.message_id,
          msgType: input.data.msg_type,
          content: input.data.content,
          inThread: input.data.reply_in_thread === true,
          ...(uuid !== undefined && uuid !== "" ? { uuid } : {}),
        });
        return { code: 0, msg: "success", data: messageIdOf(await answer.json()) };
      },
      async patch(input) {
        await call("PATCH", `/v1/message/${encodeURIComponent(input.path.message_id)}`, {
          content: input.data.content,
        });
        return { code: 0, msg: "success" };
      },
      async get(input) {
        const answer = await operation("GET", `/v1/message/${encodeURIComponent(input.path.message_id)}/sender`);
        // The gateway answers `{openId, appId, senderType}`; put it back where the caller looks —
        // the quoted-message check reads `sender.id` / `sender.sender_type`.
        return {
          code: 0,
          msg: "success",
          data: {
            items: [
              {
                sender: {
                  id: (answer as unknown as { appId?: string }).appId,
                  open_bot_id: (answer as unknown as { openId?: string }).openId,
                  sender_type: (answer as unknown as { senderType?: string }).senderType,
                },
              },
            ],
          },
        };
      },
    },
    messageResource: {
      async get(input) {
        const query = new URLSearchParams({ fileKey: input.path.file_key, type: input.params.type });
        const response = await call(
          "GET",
          `/v1/message/${encodeURIComponent(input.path.message_id)}/resource?${query.toString()}`,
          undefined,
          DOWNLOAD_TIMEOUT_MS,
        );
        const bytes = Buffer.from(await response.arrayBuffer());
        return {
          async *getReadableStream() {
            yield bytes;
          },
        };
      },
    },
    messageReaction: {
      async create(input) {
        const answer = (await operation("POST", `/v1/message/${encodeURIComponent(input.path.message_id)}/reaction`, {
          emoji: input.data.reaction_type.emoji_type,
        })) as unknown as { reactionId?: string };
        // Put the id back under the SDK's name: callers read `data.reaction_id`.
        return { code: 0, msg: "success", data: { reaction_id: answer.reactionId } };
      },
      async delete(input) {
        await call(
          "DELETE",
          `/v1/message/${encodeURIComponent(input.path.message_id)}/reaction/${encodeURIComponent(input.path.reaction_id)}`,
        );
        return { code: 0, msg: "success" };
      },
    },
    cardkit: {
      async create(cardJson) {
        const response = await call("POST", "/v1/cardkit/cards", { cardJson });
        const body = (await response.json()) as { cardId?: string };
        if (typeof body.cardId !== "string" || body.cardId.length === 0) {
          throw new Error("gateway returned no cardId");
        }
        return body.cardId;
      },
      async streamContent(cardId, elementId, content, sequence, uuid) {
        await call("PUT", `/v1/cardkit/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`, {
          content,
          sequence,
          ...(uuid === undefined ? {} : { uuid }),
        });
      },
      async update(cardId, cardJson, sequence, uuid) {
        await call("PUT", `/v1/cardkit/cards/${encodeURIComponent(cardId)}`, {
          cardJson,
          sequence,
          ...(uuid === undefined ? {} : { uuid }),
        });
      },
      async settings(cardId, settingsJson, sequence, uuid) {
        await call("PATCH", `/v1/cardkit/cards/${encodeURIComponent(cardId)}/settings`, {
          settingsJson,
          sequence,
          ...(uuid === undefined ? {} : { uuid }),
        });
      },
    },
    async botOpenId() {
      const answer = (await operation("GET", "/v1/bot", undefined)) as unknown as { openId?: string };
      return answer.openId;
    },
  };
}

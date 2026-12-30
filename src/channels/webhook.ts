import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentRuntime } from "../runtime-types.ts";
import { context } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import { createApprovalRequester, resolveApprovalAction, type ApprovalAction } from "./approvals.ts";
import { runInboundPipeline } from "./pipeline.ts";
import { makeSurfaceId } from "../core/surface-id.ts";
import type { ChannelAdapter, ChannelPipelineDeps, InboundAudio, InboundEvent, InboundImage } from "./types.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CALLBACK_TIMEOUT_MS = 10_000;
export const MAX_CALLBACK_CACHE = 500;

export type WebhookChannelOptions = {
  runtime: AgentRuntime;
  secret: string;
  callbackUrl?: string;
  allowedSenders?: string[];
  maxSkewSeconds?: number;
  now?: () => number;
};

export type WebhookChannel = ChannelAdapter & {
  name: string;
  ownerIds: readonly string[];
};

function jsonReply(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
  return true;
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function signatureOf(secret: string, rawBody: Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (header === undefined) return false;
  const hex = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const provided = Buffer.from(hex, "hex");
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function timestampError(req: IncomingMessage, maxSkewSeconds: number, nowMs: number): string | undefined {
  if (maxSkewSeconds <= 0) return undefined;
  const raw = headerValue(req, "x-pilot-timestamp");
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return "invalid X-PiLot-Timestamp";
  const timestampMs = value > 1e11 ? value : value * 1000;
  if (Math.abs(nowMs - timestampMs) > maxSkewSeconds * 1000) return "timestamp outside replay window";
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(body: Record<string, unknown>, names: string[]): string | undefined {
  for (const name of names) {
    const value = body[name];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function validHttpUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? raw : undefined;
  } catch (error: unknown) {
    logError("webhook", "invalid callback URL", error);
    return undefined;
  }
}

function parseImages(value: unknown): InboundImage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images: InboundImage[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const data = typeof item.data === "string" ? item.data : undefined;
    const url = typeof item.url === "string" ? item.url : undefined;
    const mimeType = typeof item.mimeType === "string" ? item.mimeType : typeof item.mime_type === "string" ? item.mime_type : undefined;
    if (data !== undefined || url !== undefined) images.push({ data, url, mimeType });
  }
  return images.length > 0 ? images : undefined;
}

function parseAudio(value: unknown): InboundAudio | undefined {
  if (!isRecord(value)) return undefined;
  const data = typeof value.data === "string" ? value.data : undefined;
  const url = typeof value.url === "string" ? value.url : undefined;
  const mimeType = typeof value.mimeType === "string" ? value.mimeType : typeof value.mime_type === "string" ? value.mime_type : undefined;
  const extension = typeof value.extension === "string" ? value.extension : undefined;
  if (data === undefined && url === undefined) return undefined;
  return { data, url, mimeType, extension };
}

function parseAction(body: Record<string, unknown>): ApprovalAction | undefined {
  const raw = typeof body.action === "string" ? body.action.toLowerCase() : typeof body.approved === "boolean" ? (body.approved ? "approve" : "deny") : undefined;
  if (raw === "approve" || raw === "approved" || raw === "allow") return "approve";
  if (raw === "deny" || raw === "denied" || raw === "reject") return "deny";
  if (raw === "session") return "session";
  if (raw === "all") return "all";
  return undefined;
}

export function createWebhookChannel(options: WebhookChannelOptions): WebhookChannel {
  const name = "default";
  const secret = options.secret;
  const ownerIds = options.allowedSenders ?? [];
  const maxSkewSeconds = options.maxSkewSeconds ?? 300;
  const now = options.now ?? Date.now;
  const callbackBySurface = new Map<string, string>();
  let startedAt = Date.now();
  let ready = false;
  let flaps = 0;
  let lastError: string | undefined;
  let lastErrorAt: number | undefined;

  async function postCallback(url: string, payload: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify(payload);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pilot-signature-256": signatureOf(secret, Buffer.from(body, "utf8")),
      },
      body,
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`callback failed: HTTP ${response.status}`);
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const url = callbackBySurface.get(surfaceId) ?? validHttpUrl(options.callbackUrl ?? "");
    if (url === undefined) {
      log("webhook", "reply has no callback URL", { surfaceId, chars: text.length });
      return;
    }
    try {
      await postCallback(url, { type: "reply", surfaceId, text });
    } catch (error: unknown) {
      flaps += 1;
      lastError = error instanceof Error ? error.message : String(error);
      lastErrorAt = Date.now();
      logError("webhook", "could not post reply callback", error);
    }
  }

  const requester = createApprovalRequester({
    channel: { kind: "webhook", notify: notifySurface },
    harness: options.runtime.harness,
    context,
  });

  function rememberCallback(surfaceId: string, url: string): void {
    callbackBySurface.delete(surfaceId);
    callbackBySurface.set(surfaceId, url);
    while (callbackBySurface.size > MAX_CALLBACK_CACHE) {
      const oldest = callbackBySurface.keys().next().value;
      if (oldest === undefined) break;
      callbackBySurface.delete(oldest);
    }
  }

  const adapter: WebhookChannel = {
    kind: "webhook",
    name,
    ownerIds,
    chunkPolicy: { maxChars: 4000, labelMaxChars: 80 },
    start: async () => {
      startedAt = Date.now();
      ready = secret.length > 0;
    },
    stop: async () => {
      ready = false;
      callbackBySurface.clear();
    },
    notify: notifySurface,
    startTurn: async (surfaceId: string, text: string, key: string): Promise<boolean> => {
      const owner = ownerIds[0];
      if (owner === undefined) {
        log("webhook", "routine skipped: no owner sender configured", { surfaceId });
        return false;
      }
      const deps: ChannelPipelineDeps = { runtime: options.runtime, channel: adapter, ownerIds, deliver: (id, reply) => adapter.notify(id, reply) };
      const result = await runInboundPipeline(deps, {
        kind: "webhook",
        id: key,
        key,
        surfaceId,
        senderId: owner,
        text,
        chatType: "p2p",
      });
      return result.handled;
    },
    requestApproval: (request: ApprovalRequest): Promise<ApprovalDecision> => requester(request),
    status: (): ChannelStatus => ({
      kind: "webhook",
      enabled: true,
      ready,
      since: startedAt,
      flaps,
      ...(lastError !== undefined ? { lastError, lastErrorAt } : {}),
      detail: secret.length > 0 ? "HMAC-SHA256 inbound + callback" : "disabled: secret empty",
    }),
    notifyOwner: async (text: string): Promise<void> => {
      const ownerSurface = await getChannelOwnerSurface(options.runtime.harness, context, "webhook");
      await notifySurface(ownerSurface ?? makeSurfaceId("webhook", `${name}:owner`), text);
    },
    handleHttp: async (req, res, _url, path): Promise<boolean> => {
      if (!path.startsWith("/channels/webhook/")) return false;
      const segments = path.slice("/channels/webhook/".length).split("/").filter((part) => part.length > 0);
      let routeName: string;
      try {
        routeName = decodeURIComponent(segments[0] ?? "");
      } catch (error: unknown) {
        logError("webhook", "invalid URL encoding in webhook route", error);
        return jsonReply(res, 400, { ok: false, error: "invalid channel name" });
      }
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(routeName)) return jsonReply(res, 400, { ok: false, error: "invalid channel name" });
      const isApproval = segments.length === 2 && segments[1] === "approval";
      const isInbound = segments.length === 1;
      if (!isInbound && !isApproval) return jsonReply(res, 404, { ok: false, error: "not found" });
      if (req.method !== "POST") return jsonReply(res, 405, { ok: false, error: "method not allowed" });
      if (secret.length === 0) return jsonReply(res, 404, { ok: false, error: "webhook channel disabled" });

      let raw: Buffer;
      try {
        raw = await readRawBody(req);
      } catch (error: unknown) {
        logError("webhook", "could not read request body", error);
        return jsonReply(res, 413, { ok: false, error: "request body too large or unreadable" });
      }
      if (!verifySignature(secret, raw, headerValue(req, "x-pilot-signature-256"))) {
        log("webhook", "rejected request with invalid signature", { route: isApproval ? "approval" : "inbound" });
        return jsonReply(res, 401, { ok: false, error: "invalid signature" });
      }
      const tsError = timestampError(req, maxSkewSeconds, now());
      if (tsError !== undefined) return jsonReply(res, 401, { ok: false, error: tsError });

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch (error: unknown) {
        logError("webhook", "invalid JSON body", error);
        return jsonReply(res, 400, { ok: false, error: "invalid JSON" });
      }
      if (!isRecord(parsed)) return jsonReply(res, 400, { ok: false, error: "JSON body must be an object" });

      if (isApproval) {
        const senderId = stringField(parsed, ["senderId", "sender_id", "sender", "by"]);
        if (senderId === undefined) return jsonReply(res, 400, { ok: false, error: "senderId required" });
        if (ownerIds.length === 0 || !ownerIds.includes(senderId)) {
          log("webhook", "rejected approval from non-owner", { senderId });
          return jsonReply(res, 403, { ok: false, error: "sender is not an owner" });
        }
        const query = stringField(parsed, ["callId", "call_id", "id", "shortId", "short_id"]);
        const action = parseAction(parsed);
        if (query === undefined || action === undefined) {
          return jsonReply(res, 400, { ok: false, error: "callId and action/approved required" });
        }
        const outcome = await resolveApprovalAction({
          action,
          query,
          by: `webhook:${senderId}`,
          runtime: { grantSession: options.runtime.grantSession },
        });
        if (!outcome.ok) return jsonReply(res, 404, { ok: false, error: outcome.error });
        return jsonReply(res, 200, { ok: true, callId: outcome.callId, granted: outcome.granted, action });
      }

      const text = stringField(parsed, ["text", "content", "message"]);
      if (text === undefined) return jsonReply(res, 400, { ok: false, error: "text required" });
      const senderId = stringField(parsed, ["senderId", "sender_id", "sender"]);
      if (senderId === undefined) return jsonReply(res, 400, { ok: false, error: "senderId required" });
      const sessionId = stringField(parsed, ["sessionId", "session_id", "session", "chatId", "chat_id"]) ?? senderId;
      if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(sessionId)) return jsonReply(res, 400, { ok: false, error: "invalid sessionId" });
      const eventId = stringField(parsed, ["id", "messageId", "message_id"]) ?? randomUUID();
      const callbackRaw = stringField(parsed, ["callbackUrl", "callback_url"]);
      let callbackUrl: string | undefined;
      if (callbackRaw !== undefined) {
        callbackUrl = validHttpUrl(callbackRaw);
        if (callbackUrl === undefined) return jsonReply(res, 400, { ok: false, error: "callbackUrl must be http or https" });
      } else if (options.callbackUrl !== undefined) {
        callbackUrl = validHttpUrl(options.callbackUrl);
      }
      const surfaceId = makeSurfaceId("webhook", `${routeName}:${sessionId}`);
      if (callbackUrl !== undefined) rememberCallback(surfaceId, callbackUrl);
      const event: InboundEvent = {
        kind: "webhook",
        id: eventId,
        key: stringField(parsed, ["key", "requestId", "request_id"]),
        surfaceId,
        senderId,
        text,
        chatType: parsed["chatType"] === "group" || parsed["chat_type"] === "group" || parsed["group"] === true ? "group" : "p2p",
        images: parseImages(parsed["images"]),
        audio: parseAudio(parsed["audio"]),
        callbackUrl,
        wait: parsed["wait"] === true,
      };
      const deps: ChannelPipelineDeps = { runtime: options.runtime, channel: adapter, ownerIds };
      if (event.wait === true) {
        const pieces: string[] = [];
        const syncDeps: ChannelPipelineDeps = { ...deps, deliver: async (_surface, piece) => { pieces.push(piece); } };
        const result = await runInboundPipeline(syncDeps, event);
        const status = result.reason === "surface is closed" ? 403 : 200;
        return jsonReply(res, status, {
          ok: result.handled,
          surfaceId,
          status: result.handled ? "done" : result.reason ?? "ignored",
          answer: pieces.join(""),
          conversationId: result.conversationId ?? null,
        });
      }
      jsonReply(res, 202, { ok: true, accepted: true, id: eventId, surfaceId });
      void runInboundPipeline(deps, event).catch((error: unknown) => {
        logError("webhook", "async inbound pipeline failed", error);
      });
      return true;
    },
  };
  return adapter;
}

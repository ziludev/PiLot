import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "../runtime-types.ts";
import { context } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import { createApprovalRequester } from "./approvals.ts";
import { chunkTextByBytes } from "./chunk.ts";
import { runInboundPipeline } from "./pipeline.ts";
import { makeSurfaceId } from "../core/surface-id.ts";
import { decryptWeComMessage, deriveWeComAesKey, extractXmlTag, verifyWeComSignature } from "./wecom-crypto.ts";
import type { ChannelAdapter, ChannelPipelineDeps, InboundEvent, InboundImage, InboundAudio } from "./types.ts";

const KIND = "wecom";
const DEFAULT_API_BASE = "https://qyapi.weixin.qq.com";
const MAX_TEXT_BYTES = 2048;
const MAX_BODY_BYTES = 1_000_000;
const MAX_TARGET_CACHE = 500;

type FetchLike = typeof fetch;

export type WeComChannelOptions = {
  runtime: AgentRuntime;
  corpId: string;
  agentId: string;
  secret: string;
  token: string;
  encodingAesKey: string;
  allowedSenders?: string[];
  allowedChats?: string[];
  mentionsOnly?: boolean;
  apiBase?: string;
  fetch?: FetchLike;
  now?: () => number;
};

export type WeComChannel = ChannelAdapter & { ownerIds: readonly string[] };

type WeComTarget = { kind: "user" | "group"; userId?: string; chatId?: string };
type MediaResult = { data: string; mimeType: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buffer.length;
    if (total > limit) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function mediaExtension(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("wav")) return "wav";
  if (lower.includes("m4a")) return "m4a";
  if (lower.includes("ogg")) return "ogg";
  return "amr";
}

export function createWeComChannel(options: WeComChannelOptions): WeComChannel {
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let aesKey: Buffer | undefined;
  const ownerIds = options.allowedSenders ?? [];
  const allowedChats = options.allowedChats ?? [];
  const mentionsOnly = options.mentionsOnly ?? true;
  const configuredSecrets = [options.secret, options.token, options.encodingAesKey].filter((value) => value.length > 0);
  let accessToken: string | undefined;
  let tokenExpiresAt = 0;
  let startedAt = Date.now();
  let ready = false;
  let flaps = 0;
  let lastError: string | undefined;
  let lastErrorAt: number | undefined;
  let adapter: WeComChannel;
  const targets = new Map<string, WeComTarget>();

  function redact(text: string): string {
    let result = text;
    for (const secret of configuredSecrets) {
      result = result.split(secret).join("[REDACTED]");
    }
    if (accessToken !== undefined && accessToken.length > 0) {
      result = result.split(accessToken).join("[REDACTED]");
    }
    return result;
  }

  function rememberTarget(surfaceId: string, target: WeComTarget): void {
    targets.delete(surfaceId);
    targets.set(surfaceId, target);
    if (targets.size > MAX_TARGET_CACHE) {
      const oldest = targets.keys().next().value;
      if (typeof oldest === "string") targets.delete(oldest);
    }
  }

  function noteFailure(message: string, error: unknown): void {
    flaps += 1;
    const text = redact(errorText(error));
    lastError = text;
    lastErrorAt = Date.now();
    logError(KIND, message, text);
  }

  function numericAgentId(): number | string {
    return /^\d+$/.test(options.agentId) && Number.isSafeInteger(Number(options.agentId))
      ? Number(options.agentId)
      : options.agentId;
  }

  async function requestJson(url: string, init: RequestInit, action: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (error: unknown) {
      throw new Error(redact(`${action} failed: ${errorText(error)}`));
    }
    let raw = "";
    try {
      raw = await response.text();
    } catch (error: unknown) {
      logError(KIND, "could not read API response body", error);
      throw new Error(redact(`${action} failed: could not read response body`));
    }
    if (!response.ok) {
      throw new Error(redact(`${action} failed: HTTP ${response.status}${raw.length > 0 ? `: ${raw.slice(0, 300)}` : ""}`));
    }
    if (raw.length === 0) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      logError(KIND, "invalid JSON response from API", error);
      throw new Error(redact(`${action} failed: invalid JSON response`));
    }
    if (!isRecord(parsed)) throw new Error(redact(`${action} failed: response must be a JSON object`));
    return parsed;
  }

  function assertErrCode(parsed: Record<string, unknown>, action: string): void {
    const errcode = typeof parsed.errcode === "number" ? parsed.errcode : 0;
    if (errcode !== 0) {
      const errmsg = typeof parsed.errmsg === "string" ? parsed.errmsg : "unknown error";
      throw new Error(redact(`${action} failed: ${String(errcode)} ${errmsg}`));
    }
  }

  async function getAccessToken(force = false): Promise<string> {
    if (!force && accessToken !== undefined && now() < tokenExpiresAt) return accessToken;
    const url = `${apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(options.corpId)}&corpsecret=${encodeURIComponent(options.secret)}`;
    const parsed = await requestJson(url, { method: "GET" }, "gettoken");
    assertErrCode(parsed, "gettoken");
    const tokenValue = parsed.access_token;
    if (typeof tokenValue !== "string" || tokenValue.length === 0) {
      throw new Error(redact("gettoken failed: missing access_token"));
    }
    accessToken = tokenValue;
    const expiresIn = typeof parsed.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 7200;
    tokenExpiresAt = now() + Math.max(0, expiresIn * 1000 - 120_000);
    return tokenValue;
  }

  async function downloadMedia(mediaId: string, defaultMime: string): Promise<MediaResult> {
    const token = await getAccessToken();
    const url = `${apiBase}/cgi-bin/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(mediaId)}`;
    let response: Response;
    try {
      response = await fetchImpl(url, { method: "GET" });
    } catch (error: unknown) {
      throw new Error(redact(`media/get failed: ${errorText(error)}`));
    }
    if (!response.ok) {
      let detail = "";
      try {
        detail = await response.text();
      } catch (error: unknown) {
        logError(KIND, "could not read media error body", error);
      }
      throw new Error(redact(`media/get failed: HTTP ${response.status} ${detail.slice(0, 200)}`));
    }
    const contentType = (response.headers.get("content-type") ?? defaultMime).split(";")[0]?.trim() || defaultMime;
    if (contentType.toLowerCase().includes("json") || contentType.toLowerCase().includes("text/plain")) {
      let detail = "";
      try {
        detail = await response.text();
      } catch (error: unknown) {
        logError(KIND, "could not read media error body", error);
      }
      throw new Error(redact(`media/get returned error: ${detail.slice(0, 300)}`));
    }
    let data: Buffer;
    try {
      data = Buffer.from(await response.arrayBuffer());
    } catch (error: unknown) {
      logError(KIND, "could not read media body", error);
      throw new Error(redact("media/get failed: could not read response body"));
    }
    if (data.length === 0) throw new Error("media/get returned empty body");
    return { data: data.toString("base64"), mimeType: contentType };
  }

  async function sendUserChunk(userId: string, text: string): Promise<void> {
    const token = await getAccessToken();
    const body = {
      touser: userId,
      msgtype: "text",
      agentid: numericAgentId(),
      text: { content: text },
      safe: 0,
    };
    const parsed = await requestJson(
      `${apiBase}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      "message/send",
    );
    assertErrCode(parsed, "message/send");
  }

  async function sendGroupChunk(chatId: string, text: string): Promise<void> {
    const token = await getAccessToken();
    const body = { chatid: chatId, msgtype: "text", text: { content: text } };
    const parsed = await requestJson(
      `${apiBase}/cgi-bin/appchat/send?access_token=${encodeURIComponent(token)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      "appchat/send",
    );
    assertErrCode(parsed, "appchat/send");
  }

  function parseSurfaceId(surfaceId: string): string | undefined {
    const raw = surfaceId.startsWith(`${KIND}:`) ? surfaceId.slice(KIND.length + 1) : surfaceId;
    return raw.length > 0 ? raw : undefined;
  }

  function allowedChatIdsFor(id: string, surfaceId: string): string[] {
    const base = new Set(allowedChats.map((entry) => makeSurfaceId(KIND, entry)));
    const result = [...base];
    if (allowedChats.includes(id) && !result.includes(surfaceId)) result.push(surfaceId);
    return result;
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const raw = parseSurfaceId(surfaceId);
    if (raw === undefined) {
      logError(KIND, "invalid surface id", surfaceId);
      return;
    }
    const target = targets.get(surfaceId) ?? { kind: "user", userId: raw };
    try {
      for (const chunk of chunkTextByBytes(text, MAX_TEXT_BYTES)) {
        if (target.kind === "group" && target.chatId !== undefined) await sendGroupChunk(target.chatId, chunk);
        else if (target.userId !== undefined && target.userId.length > 0) await sendUserChunk(target.userId, chunk);
        else {
          log(KIND, "outbound skipped: surface has no delivery target", { surfaceId });
          return;
        }
      }
    } catch (error: unknown) {
      noteFailure("outbound message failed", error);
    }
  }

  async function handleInnerXml(innerXml: string): Promise<void> {
    const msgType = extractXmlTag(innerXml, "MsgType") ?? "text";
    if (msgType === "event") return;
    const fromUser = extractXmlTag(innerXml, "FromUserName");
    if (fromUser === undefined || fromUser.length === 0) {
      logError(KIND, "callback missing FromUserName", "ignored");
      return;
    }
    const msgId = extractXmlTag(innerXml, "MsgId") ?? randomUUID();
    const chatId = extractXmlTag(innerXml, "ChatId");
    const msgTypeNormalized: "text" | "image" | "voice" = msgType === "image" ? "image" : msgType === "voice" ? "voice" : "text";
    const mediaId = extractXmlTag(innerXml, "MediaId");
    const content = extractXmlTag(innerXml, "Content") ?? "";
    const recognition = extractXmlTag(innerXml, "Recognition") ?? "";
    let text = msgTypeNormalized === "text" ? content.trim() : msgTypeNormalized === "voice" ? recognition.trim() : "";
    let images: InboundImage[] | undefined;
    let audio: InboundAudio | undefined;
    if (msgTypeNormalized === "image" && mediaId !== undefined && mediaId.length > 0) {
      try {
        const media = await downloadMedia(mediaId, "image/jpeg");
        images = [{ data: media.data, mimeType: media.mimeType }];
      } catch (error: unknown) {
        noteFailure("could not download image media", error);
      }
    }
    if (msgTypeNormalized === "voice" && mediaId !== undefined && mediaId.length > 0) {
      try {
        const media = await downloadMedia(mediaId, "audio/amr");
        audio = { data: media.data, mimeType: media.mimeType, extension: mediaExtension(media.mimeType) };
      } catch (error: unknown) {
        noteFailure("could not download voice media", error);
      }
    }
    if (text.length === 0 && images === undefined && audio === undefined) return;
    const isGroup = chatId !== undefined && chatId.length > 0;
    const rawSurface = isGroup ? chatId : fromUser;
    const surfaceId = makeSurfaceId(KIND, rawSurface);
    rememberTarget(surfaceId, isGroup ? { kind: "group", chatId: rawSurface, userId: fromUser } : { kind: "user", userId: fromUser });
    const event: InboundEvent = {
      kind: KIND,
      id: msgId,
      key: msgId,
      surfaceId,
      senderId: fromUser,
      text,
      chatType: isGroup ? "group" : "p2p",
      mentionedBot: true,
      ...(images !== undefined ? { images } : {}),
      ...(audio !== undefined ? { audio } : {}),
      raw: { msgType, mediaId, chatId },
    };
    const deps: ChannelPipelineDeps = {
      runtime: options.runtime,
      channel: adapter,
      ownerIds,
      allowedChatIds: allowedChatIdsFor(rawSurface, surfaceId),
      mentionsOnly,
    };
    await runInboundPipeline(deps, event);
  }

  function handleHttpMethod(req: IncomingMessage, res: ServerResponse, url: URL, path: string): boolean | Promise<boolean> {
    if (path !== "/channels/wecom/callback") return false;
    const enabled = options.corpId.length > 0 && options.secret.length > 0 && options.token.length > 0 && options.encodingAesKey.length > 0;
    const textReply = (status: number, body: string): true => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body) });
      res.end(body);
      return true;
    };
    const key = aesKey;
    if (key === undefined) return textReply(503, "wecom channel not ready");
    if (!enabled) return textReply(404, "wecom channel disabled");
    if (req.method === "GET") {
      const signature = url.searchParams.get("msg_signature");
      const timestamp = url.searchParams.get("timestamp");
      const nonce = url.searchParams.get("nonce");
      const echostr = url.searchParams.get("echostr");
      if (signature === null || timestamp === null || nonce === null || echostr === null) return textReply(400, "missing signature parameters");
      if (!verifyWeComSignature(options.token, timestamp, nonce, echostr, signature)) return textReply(401, "invalid signature");
      try {
        return textReply(200, decryptWeComMessage(echostr, key, options.corpId));
      } catch (error: unknown) {
        logError(KIND, "could not decrypt echostr", redact(errorText(error)));
        return textReply(400, "invalid echostr");
      }
    }
    if (req.method !== "POST") return textReply(405, "method not allowed");
    return handlePost(req, res, url, textReply, key);
  }

  async function handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    textReply: (status: number, body: string) => true,
    key: Buffer,
  ): Promise<boolean> {
    const signature = url.searchParams.get("msg_signature");
    const timestamp = url.searchParams.get("timestamp");
    const nonce = url.searchParams.get("nonce");
    if (signature === null || timestamp === null || nonce === null) return textReply(400, "missing signature parameters");
    let raw: Buffer;
    try {
      raw = await readRawBody(req, MAX_BODY_BYTES);
    } catch (error: unknown) {
      logError(KIND, "could not read callback body", error);
      return textReply(413, "body too large or unreadable");
    }
    const outer = raw.toString("utf8");
    const encrypted = extractXmlTag(outer, "Encrypt");
    if (encrypted === undefined || encrypted.length === 0) return textReply(400, "missing Encrypt");
    if (!verifyWeComSignature(options.token, timestamp, nonce, encrypted, signature)) return textReply(401, "invalid signature");
    let inner: string;
    try {
      inner = decryptWeComMessage(encrypted, key, options.corpId);
    } catch (error: unknown) {
      logError(KIND, "could not decrypt callback message", redact(errorText(error)));
      return textReply(400, "invalid payload");
    }
    textReply(200, "success");
    void handleInnerXml(inner).catch((error: unknown) => {
      noteFailure("inbound handler failed", error);
    });
    return true;
  }

  const requester = createApprovalRequester({
    channel: { kind: KIND, notify: notifySurface },
    harness: options.runtime.harness,
    context,
  });

  adapter = {
    kind: KIND,
    ownerIds,
    chunkPolicy: { maxChars: MAX_TEXT_BYTES, maxBytes: MAX_TEXT_BYTES, labelMaxChars: 80 },
    start: async () => {
      startedAt = Date.now();
      ready = false;
      const enabled = options.corpId.length > 0 && options.secret.length > 0 && options.token.length > 0 && options.encodingAesKey.length > 0;
      if (!enabled) return;
      aesKey = deriveWeComAesKey(options.encodingAesKey);
      ready = true;
    },
    stop: async () => {
      ready = false;
      aesKey = undefined;
      targets.clear();
    },
    handleHttp: async (req, res, url, path) => handleHttpMethod(req, res, url, path),
    notify: notifySurface,
    startTurn: async (surfaceId: string, text: string, key: string): Promise<boolean> => {
      const owner = ownerIds[0];
      if (owner === undefined) {
        log(KIND, "routine skipped: no owner sender configured", { surfaceId });
        return false;
      }
      const raw = parseSurfaceId(surfaceId);
      const event: InboundEvent = {
        kind: KIND,
        id: key,
        key,
        surfaceId,
        senderId: owner,
        text,
        chatType: "p2p",
        mentionedBot: true,
      };
      const deps: ChannelPipelineDeps = {
        runtime: options.runtime,
        channel: adapter,
        ownerIds,
        allowedChatIds: allowedChatIdsFor(raw ?? owner, surfaceId),
        mentionsOnly: false,
      };
      const result = await runInboundPipeline(deps, event);
      return result.handled;
    },
    requestApproval: (request: ApprovalRequest): Promise<ApprovalDecision> => requester(request),
    status: (): ChannelStatus => {
      const enabled = options.corpId.length > 0 && options.secret.length > 0 && options.token.length > 0 && options.encodingAesKey.length > 0;
      return {
        kind: KIND,
        enabled,
        ready,
        since: startedAt,
        flaps,
        ...(lastError !== undefined ? { lastError, lastErrorAt: lastErrorAt ?? Date.now() } : {}),
        detail: enabled ? "WeCom encrypted callback" : "disabled: corpId, secret, token or encodingAesKey empty",
      };
    },
    notifyOwner: async (text: string): Promise<void> => {
      const ownerSurface = await getChannelOwnerSurface(options.runtime.harness, context, KIND);
      if (ownerSurface === undefined) {
        log(KIND, "owner notification skipped: no owner surface", { chars: text.length });
        return;
      }
      await notifySurface(ownerSurface, text);
    },
  };
  return adapter;
}


import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "../runtime-types.ts";
import { context } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import { createApprovalRequester } from "./approvals.ts";
import { chunkTextByChars } from "./chunk.ts";
import { runInboundPipeline } from "./pipeline.ts";
import { makeSurfaceId } from "../core/surface-id.ts";
import { createSocket, retryDelayMs, type SocketLike } from "./socket.ts";
import { createDingTalkApi, type DingTalkSendTarget, type FetchLike } from "./dingtalk-api.ts";
import type { ChannelAdapter, ChannelPipelineDeps, InboundEvent } from "./types.ts";

const KIND = "dingtalk";
const CHUNK_CHARS = 4000;
const MAX_TARGET_CACHE = 500;

export type DingTalkChannelOptions = {
  runtime: AgentRuntime;
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  apiBase?: string;
  allowedSenders?: string[];
  allowedChats?: string[];
  mentionsOnly?: boolean;
  fetch?: FetchLike;
  createSocket?: (url: string) => SocketLike;
  now?: () => number;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export type DingTalkChannel = ChannelAdapter & { ownerIds: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendTicket(endpoint: string, ticket: string): string {
  const separator = endpoint.includes("?") ? "&" : "?";
  return `${endpoint}${separator}ticket=${encodeURIComponent(ticket)}`;
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function messageText(payload: Record<string, unknown>): string {
  const text = isRecord(payload.text) ? payload.text : undefined;
  if (text !== undefined && typeof text.content === "string") return text.content.trim();
  const content = isRecord(payload.content) ? payload.content : undefined;
  if (content !== undefined && typeof content.text === "string") return content.text.trim();
  return "";
}

export function createDingTalkChannel(options: DingTalkChannelOptions): DingTalkChannel {
  const ownerIds = options.allowedSenders ?? [];
  const allowedChats = options.allowedChats ?? [];
  const mentionsOnly = options.mentionsOnly ?? true;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const retryMaxMs = options.retryMaxMs ?? 30_000;
  const createSocketImpl = options.createSocket ?? createSocket;
  const api = createDingTalkApi({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    robotCode: options.robotCode !== undefined && options.robotCode.trim().length > 0 ? options.robotCode.trim() : options.clientId,
    apiBase: options.apiBase,
    fetch: options.fetch,
    now: options.now,
  });

  let startedAt = Date.now();
  let ready = false;
  let flaps = 0;
  let lastError: string | undefined;
  let lastErrorAt: number | undefined;
  let stopping = false;
  let loopAbort: AbortController | undefined;
  let activeSocket: SocketLike | undefined;
  let adapter: DingTalkChannel;
  const targets = new Map<string, DingTalkSendTarget>();

  function rememberTarget(surfaceId: string, target: DingTalkSendTarget): void {
    targets.delete(surfaceId);
    targets.set(surfaceId, target);
    if (targets.size > MAX_TARGET_CACHE) {
      const oldest = targets.keys().next().value;
      if (typeof oldest === "string") targets.delete(oldest);
    }
  }

  function noteFailure(message: string, error: unknown): void {
    flaps += 1;
    const text = api.redact(errorText(error));
    lastError = text;
    lastErrorAt = Date.now();
    logError(KIND, message, text);
  }

  function parseTarget(surfaceId: string): DingTalkSendTarget | undefined {
    const raw = surfaceId.startsWith(`${KIND}:`) ? surfaceId.slice(KIND.length + 1) : surfaceId;
    if (raw.length === 0) return undefined;
    const known = targets.get(surfaceId);
    if (known !== undefined) return known;
    return { surfaceId, conversationId: raw, chatType: "group" };
  }

  function allowedChatIdsFor(chatId: string, surfaceId: string): string[] {
    const base = new Set(allowedChats.map((id) => makeSurfaceId(KIND, id)));
    const result = [...base];
    if (allowedChats.includes(chatId) && !result.includes(surfaceId)) result.push(surfaceId);
    return result;
  }

  function sendFrame(socket: SocketLike, frame: Record<string, unknown>): void {
    try {
      socket.send(JSON.stringify(frame));
    } catch (error: unknown) {
      noteFailure("stream send failed", error);
    }
  }

  function ackFrame(messageId: string | undefined, data: string): Record<string, unknown> {
    return {
      code: 200,
      headers: {
        ...(messageId !== undefined ? { messageId } : {}),
        contentType: "application/json",
      },
      message: "OK",
      data,
    };
  }

  async function handleBotMessage(payload: Record<string, unknown>): Promise<void> {
    const senderId = stringField(payload, ["senderStaffId", "senderId"]);
    const conversationId = stringField(payload, ["conversationId", "openConversationId"]);
    if (senderId === undefined || conversationId === undefined) {
      logError(KIND, "bot callback missing sender or conversation id", "ignored");
      return;
    }
    const text = messageText(payload);
    if (text.length === 0) return;
    const msgId = stringField(payload, ["msgId", "messageId"]) ?? randomUUID();
    const conversationType = stringField(payload, ["conversationType"]);
    const chatType: "p2p" | "group" = conversationType === "2" ? "group" : "p2p";
    const surfaceId = makeSurfaceId(KIND, conversationId);
    const sessionWebhook = stringField(payload, ["sessionWebhook"]);
    const expiresRaw = payload.sessionWebhookExpiredTime;
    const expiresAt = typeof expiresRaw === "number" && Number.isFinite(expiresRaw) ? expiresRaw : typeof expiresRaw === "string" && Number.isFinite(Number(expiresRaw)) ? Number(expiresRaw) : undefined;
    const robotCode = stringField(payload, ["robotCode"]);
    const target: DingTalkSendTarget = {
      surfaceId,
      conversationId,
      chatType,
      userId: chatType === "p2p" ? senderId : undefined,
      ...(sessionWebhook !== undefined ? { sessionWebhook } : {}),
      ...(expiresAt !== undefined ? { sessionWebhookExpiresAt: expiresAt } : {}),
      ...(robotCode !== undefined ? { robotCode } : {}),
    };
    rememberTarget(surfaceId, target);
    const chatTitle = stringField(payload, ["conversationTitle"]);
    const senderName = stringField(payload, ["senderNick"]);
    const mentionedBot = chatType === "p2p" || payload.isInAtList === true;
    const event: InboundEvent = {
      kind: KIND,
      id: msgId,
      key: msgId,
      surfaceId,
      senderId,
      text,
      chatType,
      ...(chatTitle !== undefined ? { chatTitle } : {}),
      ...(senderName !== undefined ? { senderName } : {}),
      mentionedBot,
      raw: payload,
    };
    const deps: ChannelPipelineDeps = {
      runtime: options.runtime,
      channel: adapter,
      ownerIds,
      allowedChatIds: allowedChatIdsFor(conversationId, surfaceId),
      mentionsOnly,
    };
    await runInboundPipeline(deps, event);
  }

  function handleFrame(data: string, socket: SocketLike): void {
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch (error: unknown) {
      noteFailure("invalid stream frame JSON", error);
      return;
    }
    if (!isRecord(frame)) return;
    const headers = isRecord(frame.headers) ? frame.headers : {};
    const type = typeof frame.type === "string" ? frame.type : "";
    const topic = typeof headers.topic === "string" ? headers.topic : "";
    const messageId = typeof headers.messageId === "string" ? headers.messageId : undefined;
    if (type === "SYSTEM" && topic === "ping") {
      sendFrame(socket, ackFrame(messageId, "{}"));
      return;
    }
    if (type !== "CALLBACK") return;
    sendFrame(socket, ackFrame(messageId, "{}"));
    let payload: unknown = frame.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (error: unknown) {
        noteFailure("invalid callback payload JSON", error);
        return;
      }
    }
    if (!isRecord(payload)) return;
    if (topic === "/v1.0/im/bot/messages/get") {
      void handleBotMessage(payload).catch((error: unknown) => {
        noteFailure("bot message handler failed", error);
      });
    }
  }

  async function streamLoop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!stopping && !signal.aborted) {
      try {
        const connection = await api.openStream();
        if (stopping || signal.aborted) return;
        const socket = createSocketImpl(appendTicket(connection.endpoint, connection.ticket));
        activeSocket = socket;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            resolve();
          };
          socket.onOpen(() => {
            ready = true;
            failures = 0;
          });
          socket.onMessage((incoming) => {
            handleFrame(incoming, socket);
          });
          socket.onClose((code, reason) => {
            ready = false;
            if (!stopping && !signal.aborted) {
              failures += 1;
              noteFailure("stream socket closed", new Error(`code ${String(code)} ${reason}`));
            }
            finish();
          });
          socket.onError((error) => {
            noteFailure("stream socket error", error);
            socket.terminate();
            finish();
          });
          signal.addEventListener("abort", () => {
            socket.close();
            finish();
          }, { once: true });
        });
        activeSocket = undefined;
      } catch (error: unknown) {
        if (stopping || signal.aborted) break;
        failures += 1;
        noteFailure("stream connection failed", error);
      }
      if (stopping || signal.aborted) break;
      await delay(retryDelayMs(failures, retryBaseMs, retryMaxMs), signal);
    }
    ready = false;
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const target = parseTarget(surfaceId);
    if (target === undefined) {
      logError(KIND, "invalid surface id", surfaceId);
      return;
    }
    try {
      for (const chunk of chunkTextByChars(text, CHUNK_CHARS)) await api.sendMarkdown(target, chunk);
    } catch (error: unknown) {
      noteFailure("outbound message failed", error);
    }
  }

  const requester = createApprovalRequester({
    channel: { kind: KIND, notify: notifySurface },
    harness: options.runtime.harness,
    context,
  });

  adapter = {
    kind: KIND,
    ownerIds,
    chunkPolicy: { maxChars: CHUNK_CHARS, labelMaxChars: 80 },
    start: async () => {
      startedAt = Date.now();
      stopping = false;
      const enabled = options.clientId.length > 0 && options.clientSecret.length > 0;
      ready = enabled;
      loopAbort = new AbortController();
      if (!enabled) return;
      const signal = loopAbort.signal;
      void streamLoop(signal).catch((error: unknown) => {
        noteFailure("stream loop stopped unexpectedly", error);
      });
    },
    stop: async () => {
      stopping = true;
      ready = false;
      loopAbort?.abort();
      loopAbort = undefined;
      activeSocket?.close();
      activeSocket = undefined;
      targets.clear();
    },
    notify: notifySurface,
    startTurn: async (surfaceId: string, text: string, key: string): Promise<boolean> => {
      const owner = ownerIds[0];
      if (owner === undefined) {
        log(KIND, "routine skipped: no owner sender configured", { surfaceId });
        return false;
      }
      const target = parseTarget(surfaceId);
      if (target !== undefined && !targets.has(surfaceId)) rememberTarget(surfaceId, target);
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
        allowedChatIds: allowedChatIdsFor(target?.conversationId ?? owner, surfaceId),
        mentionsOnly: false,
      };
      const result = await runInboundPipeline(deps, event);
      return result.handled;
    },
    requestApproval: (request: ApprovalRequest): Promise<ApprovalDecision> => requester(request),
    status: (): ChannelStatus => {
      const enabled = options.clientId.length > 0 && options.clientSecret.length > 0;
      return {
        kind: KIND,
        enabled,
        ready,
        since: startedAt,
        flaps,
        ...(lastError !== undefined ? { lastError, lastErrorAt: lastErrorAt ?? Date.now() } : {}),
        detail: enabled ? "DingTalk Stream Mode" : "disabled: clientId or clientSecret empty",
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

import type { AgentRuntime } from "../runtime-types.ts";
import { context } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import { createApprovalRequester, freezeApprovalPrompt, resolveApprovalAction, type ApprovalAction } from "./approvals.ts";
import { chunkTextByChars } from "./chunk.ts";
import { runInboundPipeline } from "./pipeline.ts";
import { makeSurfaceId } from "../core/surface-id.ts";
import type { ApprovalPrompt, ChannelAdapter, ChannelPipelineDeps, InboundEvent, OutboundHandle } from "./types.ts";

const KIND = "telegram";
const CHUNK_CHARS = 4096;
const POLL_TIMEOUT_SECONDS = 25;
const DEFAULT_API_BASE = "https://api.telegram.org";

type FetchLike = typeof fetch;

export type TelegramChannelOptions = {
  runtime: AgentRuntime;
  token: string;
  allowedSenders?: string[];
  allowedChats?: string[];
  mentionsOnly?: boolean;
  apiBase?: string;
  botUsername?: string;
  fetch?: FetchLike;
  pollTimeoutSeconds?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export type TelegramChannel = ChannelAdapter & { ownerIds: readonly string[] };

type TelegramTarget = { chatId: string; threadId?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTarget(surfaceId: string): TelegramTarget | undefined {
  const raw = surfaceId.startsWith("tg:") ? surfaceId.slice(3) : surfaceId;
  const parts = raw.split(":");
  const chatId = parts[0];
  if (chatId === undefined || chatId.length === 0) return undefined;
  if (parts.length === 1) return { chatId };
  if (parts.length === 2 && /^[0-9]+$/.test(parts[1] ?? "")) return { chatId, threadId: Number(parts[1]) };
  return undefined;
}

function makeTargetSurfaceId(chatId: string, threadId?: number): string {
  return makeSurfaceId(KIND, threadId === undefined ? chatId : `${chatId}:${String(threadId)}`);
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function mentionsUsername(text: string, botUsername: string | undefined): boolean {
  if (botUsername === undefined || botUsername.length === 0) return false;
  const needle = `@${botUsername.toLowerCase()}`;
  const lower = text.toLowerCase();
  let from = 0;
  while (from < lower.length) {
    const at = lower.indexOf(needle, from);
    if (at === -1) return false;
    const before = at > 0 ? lower[at - 1] ?? "" : "";
    const after = lower[at + needle.length] ?? "";
    const word = /[a-z0-9_]/;
    if ((before === "" || !word.test(before)) && (after === "" || !word.test(after))) return true;
    from = at + 1;
  }
  return false;
}

function mentionedIn(
  text: string,
  entities: unknown,
  botUsername: string | undefined,
  replyToFromId: string | undefined,
  botId: string | undefined,
): boolean {
  if (botId !== undefined && replyToFromId === botId) return true;
  if (mentionsUsername(text, botUsername)) return true;
  if (Array.isArray(entities)) {
    const needle = botUsername !== undefined && botUsername.length > 0 ? `@${botUsername.toLowerCase()}` : undefined;
    for (const entity of entities) {
      if (!isRecord(entity) || (entity.type !== "mention" && entity.type !== "bot_command")) continue;
      if (needle === undefined) return true;
      if (typeof entity.offset === "number" && typeof entity.length === "number") {
        const slice = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
        if (entity.type === "mention" && slice === needle) return true;
        if (entity.type === "bot_command" && slice.endsWith(needle)) return true;
      }
    }
  }
  return false;
}

export function createTelegramChannel(options: TelegramChannelOptions): TelegramChannel {
  const token = options.token;
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const ownerIds = options.allowedSenders ?? [];
  const allowedChats = options.allowedChats ?? [];
  const mentionsOnly = options.mentionsOnly ?? true;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const retryMaxMs = options.retryMaxMs ?? 30_000;

  let startedAt = Date.now();
  let ready = false;
  let flaps = 0;
  let lastError: string | undefined;
  let lastErrorAt: number | undefined;
  let stopping = false;
  let pollAbort: AbortController | undefined;
  let botUsername = options.botUsername;
  let botId: string | undefined;
  let adapter: TelegramChannel;

  function noteFailure(message: string, error: unknown): void {
    flaps += 1;
    const text = redact(errorText(error), [token]);
    lastError = text;
    lastErrorAt = Date.now();
    logError(KIND, message, text);
  }

  async function api<T = unknown>(method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
    let data: unknown;
    try {
      data = await response.json();
    } catch (error: unknown) {
      throw new Error(`Telegram ${method} returned invalid JSON: ${errorText(error)}`);
    }
    if (!isRecord(data) || data.ok !== true) {
      const description = isRecord(data) && typeof data.description === "string" ? data.description : `HTTP ${response.status}`;
      throw new Error(`Telegram ${method} failed: ${description}`);
    }
    return data.result as T;
  }

  async function sendMessage(target: TelegramTarget, text: string, replyMarkup?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await api<unknown>("sendMessage", {
      chat_id: target.chatId,
      text,
      ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
      ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
    });
    return isRecord(result) ? result : {};
  }

  async function editMessageText(target: TelegramTarget, messageId: number, text: string, final: boolean): Promise<void> {
    await api<unknown>("editMessageText", {
      chat_id: target.chatId,
      message_id: messageId,
      text,
      ...(final ? { reply_markup: { inline_keyboard: [] } } : {}),
    });
  }

  async function answerCallbackQuery(callbackId: string, text?: string): Promise<void> {
    try {
      await api<unknown>("answerCallbackQuery", {
        callback_query_id: callbackId,
        ...(text !== undefined && text.length > 0 ? { text } : {}),
      });
    } catch (error: unknown) {
      noteFailure("answerCallbackQuery failed", error);
    }
  }

  async function downloadFile(fileId: string, fallbackMime: string, signal?: AbortSignal): Promise<{ data: string; mimeType: string } | undefined> {
    try {
      const info = await api<unknown>("getFile", { file_id: fileId }, signal);
      if (!isRecord(info) || typeof info.file_path !== "string" || info.file_path.length === 0) return undefined;
      const response = await fetchImpl(`${apiBase}/file/bot${token}/${encodeURI(info.file_path)}`, {
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!response.ok) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("Telegram file exceeds 20MB");
      const mimeType = typeof info.mime_type === "string" ? info.mime_type : fallbackMime;
      return { data: bytes.toString("base64"), mimeType };
    } catch (error: unknown) {
      noteFailure("file download failed", error);
      return undefined;
    }
  }

  function allowedChatIdsFor(chatId: string, surfaceId: string): string[] {
    const base = new Set(allowedChats.map((id) => makeSurfaceId(KIND, id)));
    const result = [...base];
    if (allowedChats.includes(chatId) || base.has(makeSurfaceId(KIND, chatId))) result.push(surfaceId);
    return result;
  }

  async function parseMessage(message: Record<string, unknown>, updateId: number, signal?: AbortSignal): Promise<InboundEvent | undefined> {
    const chat = message.chat;
    const from = message.from;
    if (!isRecord(chat) || !isRecord(from)) return undefined;
    if (from.is_bot === true) return undefined;
    const chatId = typeof chat.id === "number" || typeof chat.id === "string" ? String(chat.id) : undefined;
    const senderId = typeof from.id === "number" || typeof from.id === "string" ? String(from.id) : undefined;
    if (chatId === undefined || senderId === undefined) return undefined;
    const threadId = typeof message.message_thread_id === "number" ? message.message_thread_id : undefined;
    const chatType = chat.type === "private" ? "p2p" : "group";
    const rawText = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
    const surfaceId = makeTargetSurfaceId(chatId, threadId);
    const replyTo = isRecord(message.reply_to_message) ? message.reply_to_message : undefined;
    const replyFrom = replyTo !== undefined && isRecord(replyTo.from) ? replyTo.from : undefined;
    const replyToFromId = replyFrom !== undefined && (typeof replyFrom.id === "number" || typeof replyFrom.id === "string") ? String(replyFrom.id) : undefined;
    const mentionedBot = chatType === "p2p" || mentionedIn(rawText, message.entities, botUsername, replyToFromId, botId);
    const images: NonNullable<InboundEvent["images"]> = [];
    const photo = Array.isArray(message.photo) ? message.photo : [];
    const largest = photo.length > 0 ? photo[photo.length - 1] : undefined;
    if (isRecord(largest) && typeof largest.file_id === "string") {
      const image = await downloadFile(largest.file_id, "image/jpeg", signal);
      if (image !== undefined) images.push(image);
    }
    const document = isRecord(message.document) ? message.document : undefined;
    if (document !== undefined && typeof document.file_id === "string" && typeof document.mime_type === "string" && document.mime_type.startsWith("image/")) {
      const image = await downloadFile(document.file_id, document.mime_type, signal);
      if (image !== undefined) images.push(image);
    }
    let audio: InboundEvent["audio"];
    const voice = isRecord(message.voice) ? message.voice : isRecord(message.audio) ? message.audio : document !== undefined && typeof document.mime_type === "string" && document.mime_type.startsWith("audio/") ? document : undefined;
    if (voice !== undefined && typeof voice.file_id === "string") {
      const fallbackMime = typeof voice.mime_type === "string" ? voice.mime_type : "audio/ogg";
      const file = await downloadFile(voice.file_id, fallbackMime, signal);
      if (file !== undefined) {
        const ext = fallbackMime.includes("mpeg") ? "mp3" : fallbackMime.includes("wav") ? "wav" : fallbackMime.includes("m4a") ? "m4a" : "ogg";
        audio = { data: file.data, mimeType: file.mimeType, extension: ext };
      }
    }
    return {
      kind: KIND,
      id: String(updateId),
      surfaceId,
      senderId,
      text: rawText,
      chatType,
      ...(threadId !== undefined ? { threadKey: String(threadId), parentSurfaceId: makeSurfaceId(KIND, chatId) } : {}),
      ...(typeof chat.title === "string" ? { chatTitle: chat.title } : typeof chat.username === "string" ? { chatTitle: chat.username } : {}),
      mentionedBot,
      ...(images.length > 0 ? { images } : {}),
      ...(audio !== undefined ? { audio } : {}),
      raw: message,
    };
  }

  async function applyApprovalAction(senderId: string, action: ApprovalAction, query: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!ownerIds.includes(senderId)) {
      log(KIND, "rejected approval from non-owner", { senderId });
      return { ok: false, error: "sender is not an owner" };
    }
    const outcome = await resolveApprovalAction({
      action,
      query,
      by: `${KIND}:${senderId}`,
      runtime: { grantSession: options.runtime.grantSession },
    });
    return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
  }

  async function handleCallbackQuery(query: Record<string, unknown>): Promise<void> {
    const callbackId = typeof query.id === "string" ? query.id : undefined;
    const from = isRecord(query.from) ? query.from : undefined;
    const senderId = from !== undefined && (typeof from.id === "number" || typeof from.id === "string") ? String(from.id) : undefined;
    const data = typeof query.data === "string" ? query.data : "";
    const [prefix, actionRaw, approvalQuery] = data.split(":");
    const validAction = actionRaw === "approve" || actionRaw === "session" || actionRaw === "all" || actionRaw === "deny";
    if (callbackId === undefined) return;
    if (prefix !== "apr" || !validAction || approvalQuery === undefined || senderId === undefined) {
      await answerCallbackQuery(callbackId, "无效的审批操作");
      return;
    }
    const outcome = await applyApprovalAction(senderId, actionRaw, approvalQuery);
    await answerCallbackQuery(callbackId, outcome.ok ? "已处理" : outcome.error);
  }

  async function handleUpdate(update: Record<string, unknown>, updateId: number, signal?: AbortSignal): Promise<void> {
    if (isRecord(update.callback_query)) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    if (!isRecord(update.message)) return;
    const event = await parseMessage(update.message, updateId, signal);
    if (event === undefined) return;
    const target = parseTarget(event.surfaceId);
    const deps: ChannelPipelineDeps = {
      runtime: options.runtime,
      channel: adapter,
      ownerIds,
      allowedChatIds: allowedChatIdsFor(target?.chatId ?? event.senderId, event.surfaceId),
      mentionsOnly,
    };
    await runInboundPipeline(deps, event);
  }

  async function pollLoop(abort: AbortController): Promise<void> {
    let offset = 0;
    let failures = 0;
    while (!stopping) {
      try {
        const updates = await api<unknown>(
          "getUpdates",
          {
            offset,
            timeout: options.pollTimeoutSeconds ?? POLL_TIMEOUT_SECONDS,
            allowed_updates: ["message", "callback_query"],
          },
          abort.signal,
        );
        ready = true;
        failures = 0;
        if (!Array.isArray(updates)) {
          noteFailure("getUpdates returned a non-array", new Error("invalid getUpdates result"));
          continue;
        }
        for (const item of updates) {
          if (!isRecord(item)) continue;
          const updateId = typeof item.update_id === "number" ? item.update_id : undefined;
          if (updateId === undefined) continue;
          offset = Math.max(offset, updateId + 1);
          void handleUpdate(item, updateId, abort.signal).catch((error: unknown) => {
            noteFailure("update handler failed", error);
          });
        }
        if (updates.length === 0) await delay(50, abort.signal);
      } catch (error: unknown) {
        if (stopping || abort.signal.aborted) break;
        failures += 1;
        noteFailure("getUpdates failed", error);
        await delay(Math.min(Math.max(1, retryBaseMs * 2 ** Math.min(failures - 1, 20)), retryMaxMs), abort.signal);
      }
    }
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const target = parseTarget(surfaceId);
    if (target === undefined) {
      logError(KIND, "invalid surface id", surfaceId);
      return;
    }
    try {
      for (const chunk of chunkTextByChars(text, CHUNK_CHARS)) await sendMessage(target, chunk);
    } catch (error: unknown) {
      noteFailure("sendMessage failed", error);
    }
  }

  async function sendPrompt(target: string, prompt: ApprovalPrompt): Promise<OutboundHandle | undefined> {
    const parsed = parseTarget(target);
    if (parsed === undefined) return undefined;
    const shortId = prompt.shortId;
    const replyMarkup = {
      inline_keyboard: [
        [
          { text: "✅ 允许", callback_data: `apr:approve:${shortId}` },
          { text: "❌ 拒绝", callback_data: `apr:deny:${shortId}` },
        ],
        [
          { text: "本会话允许", callback_data: `apr:session:${shortId}` },
          { text: "全部允许", callback_data: `apr:all:${shortId}` },
        ],
      ],
    };
    const result = await sendMessage(parsed, prompt.text, replyMarkup);
    const messageId = typeof result.message_id === "number" ? result.message_id : undefined;
    if (messageId === undefined) return undefined;
    return {
      id: String(messageId),
      update: async (text: string, updateOptions?: { final?: boolean }): Promise<void> => {
        await editMessageText(parsed, messageId, text, updateOptions?.final === true);
      },
      finish: async (text?: string): Promise<void> => {
        await editMessageText(parsed, messageId, text ?? prompt.text, true);
      },
    };
  }

  const requester = createApprovalRequester({
    channel: { kind: KIND, notify: notifySurface },
    harness: options.runtime.harness,
    context,
    sendPrompt: (target, prompt) => sendPrompt(target, prompt),
    onSettledPrompt: async (handle, prompt, outcome) => {
      const frozen = freezeApprovalPrompt(prompt, outcome);
      if (handle.finish !== undefined) await handle.finish(frozen);
      else await handle.update(frozen, { final: true });
    },
  });

  adapter = {
    kind: KIND,
    ownerIds,
    chunkPolicy: { maxChars: CHUNK_CHARS, labelMaxChars: 80 },
    start: async () => {
      startedAt = Date.now();
      stopping = false;
      ready = token.length > 0;
      pollAbort = new AbortController();
      if (token.length === 0) return;
      const signal = pollAbort.signal;
      if (options.botUsername === undefined) {
        try {
          const me = await api<unknown>("getMe", {}, signal);
          if (isRecord(me)) {
            if (typeof me.username === "string" && me.username.length > 0) botUsername = me.username;
            if (typeof me.id === "number" || typeof me.id === "string") botId = String(me.id);
          }
        } catch (error: unknown) {
          if (!stopping && !signal.aborted) noteFailure("getMe failed", error);
        }
      }
      if (stopping || signal.aborted) return;
      void pollLoop(pollAbort).catch((error: unknown) => {
        noteFailure("poll loop stopped unexpectedly", error);
      });
    },
    stop: async () => {
      stopping = true;
      ready = false;
      pollAbort?.abort();
      pollAbort = undefined;
    },
    notify: notifySurface,
    startTurn: async (surfaceId: string, text: string, key: string): Promise<boolean> => {
      const owner = ownerIds[0];
      if (owner === undefined) {
        log(KIND, "routine skipped: no owner sender configured", { surfaceId });
        return false;
      }
      const target = parseTarget(surfaceId);
      const event: InboundEvent = {
        kind: KIND,
        id: key,
        key,
        surfaceId,
        senderId: owner,
        text,
        chatType: "p2p",
        ...(target?.threadId !== undefined ? { threadKey: String(target.threadId) } : {}),
      };
      const deps: ChannelPipelineDeps = {
        runtime: options.runtime,
        channel: adapter,
        ownerIds,
        allowedChatIds: allowedChatIdsFor(target?.chatId ?? owner, surfaceId),
        mentionsOnly: false,
      };
      const result = await runInboundPipeline(deps, event);
      return result.handled;
    },
    requestApproval: (request: ApprovalRequest): Promise<ApprovalDecision> => requester(request),
    status: (): ChannelStatus => ({
      kind: KIND,
      enabled: token.length > 0,
      ready,
      since: startedAt,
      flaps,
      ...(lastError !== undefined ? { lastError, lastErrorAt: lastErrorAt ?? Date.now() } : {}),
      detail: token.length > 0 ? "Telegram long polling" : "disabled: token empty",
    }),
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


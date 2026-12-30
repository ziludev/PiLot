import type { AgentRuntime } from "../runtime-types.ts";
import { context } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import { createApprovalRequester, freezeApprovalPrompt, resolveApprovalAction, type ApprovalAction } from "./approvals.ts";
import { chunkTextByChars } from "./chunk.ts";
import { runInboundPipeline } from "./pipeline.ts";
import { makeSurfaceId } from "../core/surface-id.ts";
import { createSocket, retryDelayMs, type SocketLike } from "./socket.ts";
import type { ApprovalPrompt, ChannelAdapter, ChannelPipelineDeps, InboundEvent, OutboundHandle } from "./types.ts";

const KIND = "slack";
const CHUNK_CHARS = 39_000;
const DEFAULT_API_BASE = "https://slack.com/api";

type FetchLike = typeof fetch;

export type SlackChannelOptions = {
  runtime: AgentRuntime;
  botToken: string;
  appToken: string;
  allowedSenders?: string[];
  allowedChats?: string[];
  mentionsOnly?: boolean;
  apiBase?: string;
  fetch?: FetchLike;
  createSocket?: (url: string) => SocketLike;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export type SlackChannel = ChannelAdapter & { ownerIds: readonly string[] };

type SlackTarget = { channel: string; threadTs?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTarget(surfaceId: string): SlackTarget | undefined {
  const raw = surfaceId.startsWith("slack:") ? surfaceId.slice(6) : surfaceId;
  const parts = raw.split(":");
  const channel = parts[0];
  if (channel === undefined || channel.length === 0) return undefined;
  if (parts.length === 1) return { channel };
  if (parts.length === 2 && parts[1] !== undefined && parts[1].length > 0) return { channel, threadTs: parts[1] };
  return undefined;
}

function makeTargetSurfaceId(channel: string, threadTs?: string): string {
  return makeSurfaceId(KIND, threadTs === undefined ? channel : `${channel}:${threadTs}`);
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

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export function createSlackChannel(options: SlackChannelOptions): SlackChannel {
  const botToken = options.botToken;
  const appToken = options.appToken;
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const makeSocket = options.createSocket ?? createSocket;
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
  let botUserId: string | undefined;
  let socket: SocketLike | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let stopController: AbortController | undefined;
  let adapter: SlackChannel;

  function noteFailure(message: string, error: unknown): void {
    flaps += 1;
    const text = redact(errorText(error), [botToken, appToken]);
    lastError = text;
    lastErrorAt = Date.now();
    logError(KIND, message, text);
  }

  async function api<T = unknown>(method: string, payload: Record<string, unknown>, token: string, form: boolean, signal?: AbortSignal): Promise<T> {
    const response = await fetchImpl(`${apiBase}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
      },
      body: form ? "" : JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
    let data: unknown;
    try {
      data = await response.json();
    } catch (error: unknown) {
      throw new Error(`Slack ${method} returned invalid JSON: ${errorText(error)}`);
    }
    if (!isRecord(data) || data.ok !== true) {
      const description = isRecord(data) && typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
      throw new Error(`Slack ${method} failed: ${description}`);
    }
    return data as T;
  }

  async function postMessage(target: SlackTarget, text: string, blocks?: unknown[]): Promise<Record<string, unknown>> {
    return api<Record<string, unknown>>("chat.postMessage", {
      channel: target.channel,
      text,
      ...(target.threadTs !== undefined ? { thread_ts: target.threadTs } : {}),
      ...(blocks !== undefined ? { blocks } : {}),
    }, botToken, false);
  }

  async function updateMessage(target: SlackTarget, ts: string, text: string, blocks?: unknown[]): Promise<void> {
    await api<unknown>("chat.update", {
      channel: target.channel,
      ts,
      text,
      ...(blocks !== undefined ? { blocks } : {}),
    }, botToken, false);
  }

  function allowedChatIdsFor(channel: string, surfaceId: string): string[] {
    const base = new Set(allowedChats.map((id) => makeSurfaceId(KIND, id)));
    const result = [...base];
    if (allowedChats.includes(channel) || base.has(makeSurfaceId(KIND, channel))) result.push(surfaceId);
    return result;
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

  async function handleInteractive(payload: Record<string, unknown>): Promise<void> {
    const user = isRecord(payload.user) ? payload.user : undefined;
    const senderId = user !== undefined && typeof user.id === "string" ? user.id : undefined;
    if (senderId === undefined) return;
    const actions = Array.isArray(payload.actions) ? payload.actions : [];
    const first = actions.length > 0 && isRecord(actions[0]) ? actions[0] : undefined;
    if (first === undefined) return;
    const value = typeof first.value === "string" ? first.value : typeof first.action_id === "string" ? first.action_id : "";
    const [prefix, actionRaw, approvalQuery] = value.split(":");
    const validAction = actionRaw === "approve" || actionRaw === "session" || actionRaw === "all" || actionRaw === "deny";
    if (prefix !== "apr" || !validAction || approvalQuery === undefined) return;
    const outcome = await applyApprovalAction(senderId, actionRaw, approvalQuery);
    if (!outcome.ok) log(KIND, "approval action rejected", { senderId, error: outcome.error });
  }

  async function handleEventEnvelope(envelope: Record<string, unknown>): Promise<void> {
    const payload = isRecord(envelope.payload) ? envelope.payload : undefined;
    if (payload === undefined) return;
    const event = isRecord(payload.event) ? payload.event : undefined;
    if (event === undefined || (event.type !== "message" && event.type !== "app_mention")) return;
    if (typeof event.channel !== "string" || typeof event.user !== "string") return;
    if (typeof event.bot_id === "string" || typeof event.subtype === "string") return;
    if (botUserId !== undefined && event.user === botUserId) return;
    const ts = typeof event.ts === "string" ? event.ts : undefined;
    if (ts === undefined) return;
    const channel = event.channel;
    const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : undefined;
    const surfaceId = makeTargetSurfaceId(channel, threadTs);
    const text = typeof event.text === "string" ? event.text : "";
    const p2p = event.channel_type === "im" || channel.startsWith("D");
    const mentionedBot = event.type === "app_mention" || p2p || (botUserId !== undefined ? text.includes(`<@${botUserId}>`) : /<@[A-Za-z0-9]+>/.test(text));
    const inbound: InboundEvent = {
      kind: KIND,
      id: ts,
      surfaceId,
      senderId: event.user,
      text,
      chatType: p2p ? "p2p" : "group",
      ...(threadTs !== undefined ? { threadKey: threadTs, parentSurfaceId: makeSurfaceId(KIND, channel) } : {}),
      mentionedBot,
      raw: event,
    };
    const deps: ChannelPipelineDeps = {
      runtime: options.runtime,
      channel: adapter,
      ownerIds,
      allowedChatIds: allowedChatIdsFor(channel, surfaceId),
      mentionsOnly,
    };
    await runInboundPipeline(deps, inbound);
  }

  async function handleSocketMessage(sock: SocketLike, data: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error: unknown) {
      noteFailure("invalid socket payload", error);
      return;
    }
    if (!isRecord(parsed)) return;
    if (typeof parsed.envelope_id === "string") {
      try {
        sock.send(JSON.stringify({ envelope_id: parsed.envelope_id }));
      } catch (error: unknown) {
        noteFailure("envelope acknowledgement failed", error);
      }
    }
    if (parsed.type === "hello") {
      ready = true;
      return;
    }
    if (parsed.type === "events_api") {
      await handleEventEnvelope(parsed);
      return;
    }
    if (parsed.type === "interactive") {
      const payload = isRecord(parsed.payload) ? parsed.payload : undefined;
      if (payload !== undefined) await handleInteractive(payload);
      return;
    }
    if (parsed.type === "disconnect") {
      sock.close();
    }
  }

  function scheduleReconnect(signal: AbortSignal): void {
    if (stopping || signal.aborted || reconnectTimer !== undefined) return;
    const delay = retryDelayMs(reconnectAttempt, retryBaseMs, retryMaxMs);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void openConnection(signal);
    }, delay);
  }

  async function openConnection(signal: AbortSignal): Promise<void> {
    if (stopping || signal.aborted) return;
    try {
      const opened = await api<unknown>("apps.connections.open", {}, appToken, true, signal);
      if (!isRecord(opened) || typeof opened.url !== "string" || opened.url.length === 0) {
        throw new Error("Slack apps.connections.open returned no url");
      }
      if (stopping || signal.aborted) return;
      const sock = makeSocket(opened.url);
      socket = sock;
      sock.onOpen(() => {
        if (stopping) return;
        ready = true;
        reconnectAttempt = 0;
      });
      sock.onMessage((message) => {
        void handleSocketMessage(sock, message).catch((error: unknown) => {
          noteFailure("socket message handler failed", error);
        });
      });
      sock.onClose((code, reason) => {
        if (socket === sock) socket = undefined;
        ready = false;
        if (stopping) return;
        noteFailure("socket closed", new Error(`code=${String(code)} reason=${reason}`));
        scheduleReconnect(signal);
      });
      sock.onError((error) => {
        noteFailure("socket error", error);
      });
    } catch (error: unknown) {
      if (stopping || signal.aborted) return;
      noteFailure("apps.connections.open failed", error);
      scheduleReconnect(signal);
    }
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const target = parseTarget(surfaceId);
    if (target === undefined) {
      logError(KIND, "invalid surface id", surfaceId);
      return;
    }
    try {
      for (const chunk of chunkTextByChars(text, CHUNK_CHARS)) await postMessage(target, chunk);
    } catch (error: unknown) {
      noteFailure("chat.postMessage failed", error);
    }
  }

  async function sendPrompt(target: string, prompt: ApprovalPrompt): Promise<OutboundHandle | undefined> {
    const parsed = parseTarget(target);
    if (parsed === undefined) return undefined;
    const shortId = prompt.shortId;
    const blocks = [
      { type: "section", text: { type: "plain_text", text: truncate(prompt.text, 2_900) } },
      {
        type: "actions",
        block_id: `approval:${shortId}`,
        elements: [
          { type: "button", text: { type: "plain_text", text: "允许" }, style: "primary", action_id: `apr:approve:${shortId}`, value: `apr:approve:${shortId}` },
          { type: "button", text: { type: "plain_text", text: "拒绝" }, style: "danger", action_id: `apr:deny:${shortId}`, value: `apr:deny:${shortId}` },
          { type: "button", text: { type: "plain_text", text: "本会话允许" }, action_id: `apr:session:${shortId}`, value: `apr:session:${shortId}` },
          { type: "button", text: { type: "plain_text", text: "全部允许" }, action_id: `apr:all:${shortId}`, value: `apr:all:${shortId}` },
        ],
      },
    ];
    const result = await postMessage(parsed, prompt.text, blocks);
    const ts = typeof result.ts === "string" ? result.ts : undefined;
    if (ts === undefined) return undefined;
    return {
      id: ts,
      update: async (text: string, updateOptions?: { final?: boolean }): Promise<void> => {
        if (updateOptions?.final === true) {
          await updateMessage(parsed, ts, text, [{ type: "section", text: { type: "plain_text", text: truncate(text, 2_900) } }]);
        } else {
          await updateMessage(parsed, ts, text);
        }
      },
      finish: async (text?: string): Promise<void> => {
        const finalText = text ?? prompt.text;
        await updateMessage(parsed, ts, finalText, [{ type: "section", text: { type: "plain_text", text: truncate(finalText, 2_900) } }]);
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
      ready = false;
      reconnectAttempt = 0;
      botUserId = undefined;
      stopController = new AbortController();
      const signal = stopController.signal;
      if (botToken.length === 0 || appToken.length === 0) return;
      try {
        const auth = await api<unknown>("auth.test", {}, botToken, false, signal);
        if (isRecord(auth) && typeof auth.user_id === "string") botUserId = auth.user_id;
      } catch (error: unknown) {
        if (stopping || signal.aborted) return;
        noteFailure("auth.test failed", error);
      }
      if (stopping || signal.aborted) return;
      void openConnection(signal);
    },
    stop: async () => {
      stopping = true;
      ready = false;
      stopController?.abort();
      stopController = undefined;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const active = socket;
      socket = undefined;
      active?.close();
    },
    notify: notifySurface,
    startTurn: async (surfaceId: string, text: string, key: string): Promise<boolean> => {
      const owner = ownerIds[0];
      if (owner === undefined) {
        log(KIND, "routine skipped: no owner sender configured", { surfaceId });
        return false;
      }
      const target = parseTarget(surfaceId);
      if (target === undefined) {
        logError(KIND, "invalid surface id", surfaceId);
        return false;
      }
      const event: InboundEvent = {
        kind: KIND,
        id: key,
        key,
        surfaceId,
        senderId: owner,
        text,
        chatType: "p2p",
        ...(target.threadTs !== undefined ? { threadKey: target.threadTs } : {}),
      };
      const deps: ChannelPipelineDeps = {
        runtime: options.runtime,
        channel: adapter,
        ownerIds,
        allowedChatIds: [surfaceId],
        mentionsOnly: false,
      };
      const result = await runInboundPipeline(deps, event);
      return result.handled;
    },
    requestApproval: (request: ApprovalRequest): Promise<ApprovalDecision> => requester(request),
    status: (): ChannelStatus => ({
      kind: KIND,
      enabled: botToken.length > 0 && appToken.length > 0,
      ready,
      since: startedAt,
      flaps,
      ...(lastError !== undefined ? { lastError, lastErrorAt: lastErrorAt ?? Date.now() } : {}),
      detail: botToken.length > 0 && appToken.length > 0 ? "Slack Socket Mode" : "disabled: token empty",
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

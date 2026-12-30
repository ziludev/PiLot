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

const KIND = "discord";
const CHUNK_CHARS = 2_000;
const DEFAULT_API_BASE = "https://discord.com/api/v10";
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

type FetchLike = typeof fetch;

export type DiscordChannelOptions = {
  runtime: AgentRuntime;
  token: string;
  allowedSenders?: string[];
  allowedChats?: string[];
  mentionsOnly?: boolean;
  apiBase?: string;
  gatewayUrl?: string;
  fetch?: FetchLike;
  createSocket?: (url: string) => SocketLike;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export type DiscordChannel = ChannelAdapter & { ownerIds: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function parseChannel(surfaceId: string): string | undefined {
  const raw = surfaceId.startsWith("discord:") ? surfaceId.slice(8) : surfaceId;
  const channel = raw.split(":")[0];
  return channel !== undefined && channel.length > 0 ? channel : undefined;
}

export function createDiscordChannel(options: DiscordChannelOptions): DiscordChannel {
  const token = options.token;
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const gatewayUrl = options.gatewayUrl ?? DEFAULT_GATEWAY_URL;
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
  let socket: SocketLike | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let sequence: number | null = null;
  let sessionId: string | undefined;
  let botUserId: string | undefined;
  let stopController: AbortController | undefined;
  let adapter: DiscordChannel;

  function noteFailure(message: string, error: unknown): void {
    flaps += 1;
    const text = redact(errorText(error), [token]);
    lastError = text;
    lastErrorAt = Date.now();
    logError(KIND, message, text);
  }

  async function api<T = unknown>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const response = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 204) return undefined as T;
    let data: unknown;
    try {
      data = await response.json();
    } catch (error: unknown) {
      if (response.ok) return undefined as T;
      throw new Error(`Discord ${method} ${path} returned invalid JSON: ${errorText(error)}`);
    }
    if (!response.ok) {
      const description = isRecord(data) && typeof data.message === "string" ? data.message : `HTTP ${response.status}`;
      throw new Error(`Discord ${method} ${path} failed: ${description}`);
    }
    return data as T;
  }

  async function postMessage(channelId: string, content: string, components?: unknown[]): Promise<Record<string, unknown>> {
    const result = await api<unknown>("POST", `/channels/${channelId}/messages`, {
      content,
      ...(components !== undefined ? { components } : {}),
    });
    return isRecord(result) ? result : {};
  }

  async function updateMessage(channelId: string, messageId: string, content: string, final: boolean): Promise<void> {
    await api<unknown>("PATCH", `/channels/${channelId}/messages/${messageId}`, {
      content,
      ...(final ? { components: [] } : {}),
    });
  }

  async function interactionCallback(interactionId: string, interactionToken: string, body: Record<string, unknown>): Promise<void> {
    try {
      await api<unknown>("POST", `/interactions/${interactionId}/${interactionToken}/callback`, body);
    } catch (error: unknown) {
      noteFailure("interaction callback failed", error);
    }
  }

  function allowedChatIdsFor(channelId: string, surfaceId: string): string[] {
    const base = new Set(allowedChats.map((id) => makeSurfaceId(KIND, id)));
    const result = [...base];
    if (allowedChats.includes(channelId) || base.has(makeSurfaceId(KIND, channelId))) result.push(surfaceId);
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

  async function handleInteraction(interaction: Record<string, unknown>): Promise<void> {
    const interactionId = typeof interaction.id === "string" ? interaction.id : undefined;
    const interactionToken = typeof interaction.token === "string" ? interaction.token : undefined;
    if (interactionId === undefined || interactionToken === undefined) return;
    const data = isRecord(interaction.data) ? interaction.data : undefined;
    const customId = data !== undefined && typeof data.custom_id === "string" ? data.custom_id : "";
    const member = isRecord(interaction.member) ? interaction.member : undefined;
    const memberUser = member !== undefined && isRecord(member.user) ? member.user : undefined;
    const user = isRecord(interaction.user) ? interaction.user : memberUser;
    const senderId = user !== undefined && typeof user.id === "string" ? user.id : undefined;
    const [prefix, actionRaw, approvalQuery] = customId.split(":");
    const validAction = actionRaw === "approve" || actionRaw === "session" || actionRaw === "all" || actionRaw === "deny";
    if (prefix !== "apr" || !validAction || approvalQuery === undefined || senderId === undefined) {
      await interactionCallback(interactionId, interactionToken, { type: 4, data: { content: "无效的审批操作", flags: 64 } });
      return;
    }
    if (!ownerIds.includes(senderId)) {
      log(KIND, "rejected approval from non-owner", { senderId });
      await interactionCallback(interactionId, interactionToken, { type: 4, data: { content: "sender is not an owner", flags: 64 } });
      return;
    }
    await interactionCallback(interactionId, interactionToken, { type: 6 });
    const outcome = await applyApprovalAction(senderId, actionRaw, approvalQuery);
    if (!outcome.ok) log(KIND, "approval action rejected", { senderId, error: outcome.error });
  }

  async function handleDispatch(eventType: string, data: unknown): Promise<void> {
    if (eventType === "READY") {
      if (isRecord(data) && typeof data.session_id === "string") sessionId = data.session_id;
      if (isRecord(data) && isRecord(data.user) && typeof data.user.id === "string") botUserId = data.user.id;
      ready = true;
      reconnectAttempt = 0;
      return;
    }
    if (eventType === "RESUMED") {
      ready = true;
      reconnectAttempt = 0;
      return;
    }
    if (eventType === "MESSAGE_CREATE") {
      if (!isRecord(data)) return;
      const author = isRecord(data.author) ? data.author : undefined;
      if (author === undefined || typeof author.id !== "string") return;
      if (author.bot === true || (botUserId !== undefined && author.id === botUserId)) return;
      const channelId = typeof data.channel_id === "string" ? data.channel_id : undefined;
      const messageId = typeof data.id === "string" ? data.id : undefined;
      if (channelId === undefined || messageId === undefined) return;
      const content = typeof data.content === "string" ? data.content : "";
      const p2p = typeof data.guild_id !== "string";
      const mentions = Array.isArray(data.mentions) ? data.mentions : [];
      const mentioned = mentions.some((mention) => isRecord(mention) && typeof mention.id === "string" && mention.id === botUserId);
      const mentionedBot = p2p || mentioned || (botUserId !== undefined && (content.includes(`<@${botUserId}>`) || content.includes(`<@!${botUserId}>`)));
      const surfaceId = makeSurfaceId(KIND, channelId);
      const inbound: InboundEvent = {
        kind: KIND,
        id: messageId,
        surfaceId,
        senderId: author.id,
        text: content,
        chatType: p2p ? "p2p" : "group",
        mentionedBot,
        raw: data,
      };
      const deps: ChannelPipelineDeps = {
        runtime: options.runtime,
        channel: adapter,
        ownerIds,
        allowedChatIds: allowedChatIdsFor(channelId, surfaceId),
        mentionsOnly,
      };
      await runInboundPipeline(deps, inbound);
      return;
    }
    if (eventType === "INTERACTION_CREATE") {
      if (isRecord(data)) await handleInteraction(data);
    }
  }

  function sendGateway(sock: SocketLike, payload: Record<string, unknown>): boolean {
    try {
      sock.send(JSON.stringify(payload));
      return true;
    } catch (error: unknown) {
      noteFailure("gateway send failed", error);
      return false;
    }
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function sendHeartbeat(sock: SocketLike): void {
    sendGateway(sock, { op: 1, d: sequence });
  }

  async function handleGatewayMessage(sock: SocketLike, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      noteFailure("invalid gateway payload", error);
      return;
    }
    if (!isRecord(parsed) || typeof parsed.op !== "number") return;
    if (typeof parsed.s === "number") sequence = parsed.s;
    const op = parsed.op;
    const data = parsed.d;
    if (op === 10) {
      const interval = isRecord(data) && typeof data.heartbeat_interval === "number" ? data.heartbeat_interval : undefined;
      clearHeartbeat();
      if (interval !== undefined && interval > 0) {
        heartbeatTimer = setInterval(() => {
          sendHeartbeat(sock);
        }, interval);
      }
      const payload = sessionId === undefined
        ? { op: 2, d: { token, intents: INTENTS, properties: { os: process.platform, browser: "pilot", device: "pilot" } } }
        : { op: 6, d: { token, session_id: sessionId, seq: sequence } };
      sendGateway(sock, payload);
      return;
    }
    if (op === 1) {
      sendHeartbeat(sock);
      return;
    }
    if (op === 11) return;
    if (op === 7) {
      sock.close();
      return;
    }
    if (op === 9) {
      if (data !== true) {
        sessionId = undefined;
        sequence = null;
      }
      sock.close();
      return;
    }
    if (op === 0 && typeof parsed.t === "string") {
      await handleDispatch(parsed.t, data);
    }
  }

  function scheduleReconnect(signal: AbortSignal): void {
    if (stopping || signal.aborted || reconnectTimer !== undefined) return;
    const delay = retryDelayMs(reconnectAttempt, retryBaseMs, retryMaxMs);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      openSocket(signal);
    }, delay);
  }

  function openSocket(signal: AbortSignal): void {
    if (stopping || signal.aborted) return;
    let sock: SocketLike;
    try {
      sock = makeSocket(gatewayUrl);
    } catch (error: unknown) {
      noteFailure("gateway socket creation failed", error);
      scheduleReconnect(signal);
      return;
    }
    socket = sock;
    sock.onOpen(() => {
      if (!stopping) log(KIND, "gateway socket opened", {});
    });
    sock.onMessage((message) => {
      void handleGatewayMessage(sock, message).catch((error: unknown) => {
        noteFailure("gateway message handler failed", error);
      });
    });
    sock.onClose((code, reason) => {
      clearHeartbeat();
      if (socket === sock) socket = undefined;
      ready = false;
      if (stopping) return;
      noteFailure("gateway socket closed", new Error(`code=${String(code)} reason=${reason}`));
      scheduleReconnect(signal);
    });
    sock.onError((error) => {
      noteFailure("gateway socket error", error);
    });
  }

  async function notifySurface(surfaceId: string, text: string): Promise<void> {
    const channelId = parseChannel(surfaceId);
    if (channelId === undefined) {
      logError(KIND, "invalid surface id", surfaceId);
      return;
    }
    try {
      for (const chunk of chunkTextByChars(text, CHUNK_CHARS)) await postMessage(channelId, chunk);
    } catch (error: unknown) {
      noteFailure("message create failed", error);
    }
  }

  async function sendPrompt(target: string, prompt: ApprovalPrompt): Promise<OutboundHandle | undefined> {
    const channelId = parseChannel(target);
    if (channelId === undefined) return undefined;
    const shortId = prompt.shortId;
    const components = [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "允许", custom_id: `apr:approve:${shortId}` },
          { type: 2, style: 4, label: "拒绝", custom_id: `apr:deny:${shortId}` },
          { type: 2, style: 2, label: "本会话允许", custom_id: `apr:session:${shortId}` },
          { type: 2, style: 2, label: "全部允许", custom_id: `apr:all:${shortId}` },
        ],
      },
    ];
    const result = await postMessage(channelId, truncate(prompt.text, CHUNK_CHARS), components);
    const messageId = typeof result.id === "string" ? result.id : undefined;
    if (messageId === undefined) return undefined;
    return {
      id: messageId,
      update: async (text: string, updateOptions?: { final?: boolean }): Promise<void> => {
        await updateMessage(channelId, messageId, truncate(text, CHUNK_CHARS), updateOptions?.final === true);
      },
      finish: async (text?: string): Promise<void> => {
        await updateMessage(channelId, messageId, truncate(text ?? prompt.text, CHUNK_CHARS), true);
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
      sequence = null;
      sessionId = undefined;
      botUserId = undefined;
      stopController = new AbortController();
      if (token.length === 0) return;
      openSocket(stopController.signal);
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
      clearHeartbeat();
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
      if (parseChannel(surfaceId) === undefined) {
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
      enabled: token.length > 0,
      ready,
      since: startedAt,
      flaps,
      ...(lastError !== undefined ? { lastError, lastErrorAt: lastErrorAt ?? Date.now() } : {}),
      detail: token.length > 0 ? "Discord Gateway v10" : "disabled: token empty",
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

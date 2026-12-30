import type { Conversation } from "@earendil-works/pi-durable";
import type { EntryId } from "@earendil-works/pi-durable";
import { chatAccess, levelOf, setChatLevel, setIsolatedPolicy, setChatTurn } from "../core/access.ts";
import { rememberSurface } from "../core/channel.ts";
import { firstDelivery } from "../core/inbound-dedupe.ts";
import { updateSurfaceMeta } from "../core/surface-meta.ts";
import { turnEnded, turnStarted } from "../core/turn-lifecycle.ts";
import { enqueueTurn, type TurnSlot, type UserContent } from "../core/turn-queue.ts";
import { idNumber } from "../ids.ts";
import { logError } from "../log.ts";
import { transcribeAudio } from "../runtime/asr.ts";
import { context } from "../runtime-types.ts";
import { getChannelOwnerSurface, rememberChannelOwnerSurface } from "./owners.ts";
import { chunkTextByBytes, chunkTextByChars, truncateLabel } from "./chunk.ts";
import { GROUP_MEMBER_INSTRUCTIONS, handleSharedCommand, isOwnerAccessCommand, isOwnerCommand } from "./commands.ts";
import type { ChannelPipelineDeps, InboundEvent, OutboundHandle } from "./types.ts";

export type AuthorizeResult = { allowed: boolean; owner: boolean; reason?: string };

export type PreparedTurn = {
  handled: boolean;
  owner: boolean;
  reason?: string;
  conversation?: Conversation;
  conversationId?: number;
  slot?: TurnSlot;
};

export type ExecutedTurn = {
  conversation: Conversation;
  conversationId: number;
  answer: string;
  status?: string;
  reason?: string;
  cancelled: boolean;
};

export type PipelineResult = {
  handled: boolean;
  owner: boolean;
  reason?: string;
  conversationId?: number;
  answer?: string;
};

/** Stage 1: dedupe + access + auto-adopt an owner DM as the channel's owner surface. */
export async function authorizeInbound(deps: ChannelPipelineDeps, event: InboundEvent): Promise<AuthorizeResult> {
  const { runtime, ownerIds } = deps;
  const { harness } = runtime;
  const fresh = await firstDelivery(harness, context, `${event.kind}:${event.id}`);
  if (!fresh) return { allowed: false, owner: false, reason: "duplicate" };
  const owner = ownerIds.includes(event.senderId);
  const group = event.chatType === "group";
  const access = await chatAccess(harness, context);
  const level = levelOf(event.surfaceId, access, deps.allowedChatIds ?? []);
  const effectiveLevel = level === "closed" && event.parentSurfaceId !== undefined
    ? levelOf(event.parentSurfaceId, access, deps.allowedChatIds ?? [])
    : level;
  if (effectiveLevel === "closed") {
    if (owner && !group) {
      await rememberChannelOwnerSurface(harness, context, event.kind, event.surfaceId);
      await setChatLevel(harness, context, event.surfaceId, "owner");
      return { allowed: true, owner: true };
    }
    if (owner && group) {
      if (isOwnerAccessCommand(event.text)) return { allowed: true, owner: true };
      return { allowed: false, owner: true, reason: "surface is closed" };
    }
    try {
      const ownerSurface = await getChannelOwnerSurface(harness, context, event.kind);
      if (ownerSurface !== undefined) {
        await deps.channel.notify(ownerSurface, "有未授权会话尝试给机器人发消息，已拒绝。").catch((error: unknown) => {
          logError(event.kind, "could not notify owner about blocked chat", error);
        });
      }
    } catch (error: unknown) {
      logError(event.kind, "could not look up channel owner surface", error);
    }
    return { allowed: false, owner: false, reason: "surface is closed" };
  }
  if (owner && !group) {
    await rememberChannelOwnerSurface(harness, context, event.kind, event.surfaceId);
    return { allowed: true, owner: true };
  }
  if (group && deps.mentionsOnly === true && event.mentionedBot === false && !isOwnerCommand(event.text)) {
    return { allowed: false, owner, reason: "not mentioned" };
  }
  return { allowed: true, owner };
}

async function deliverText(deps: ChannelPipelineDeps, surfaceId: string, text: string): Promise<void> {
  const deliver = deps.deliver;
  if (deliver !== undefined) {
    await deliver(surfaceId, text);
    return;
  }
  await deps.channel.notify(surfaceId, text);
}

/** Stage 2: resolve the conversation, record access/isolation, handle commands, reserve a queue slot. */
export async function prepareTurn(
  deps: ChannelPipelineDeps,
  event: InboundEvent,
  owner: boolean,
): Promise<PreparedTurn> {
  const { runtime } = deps;
  const { harness } = runtime;
  const threadKey = event.threadKey?.trim();
  const conversation = threadKey !== undefined && threadKey.length > 0
    ? await runtime.conversationForThread(event.surfaceId, { threadKey, title: event.chatTitle })
    : await runtime.conversationFor(event.surfaceId);
  const conversationId = idNumber(conversation.id);
  rememberSurface(conversationId, event.surfaceId);
  const group = event.chatType === "group";
  if (group) await setIsolatedPolicy(harness, context, conversationId);
  await setChatTurn(harness, context, conversationId, owner ? "owner" : "member");
  try {
    await updateSurfaceMeta(harness, context, event.surfaceId, {
      chatType: event.chatType,
      ...(event.chatTitle ? { chatName: event.chatTitle } : {}),
    });
  } catch (error: unknown) {
    logError(event.kind, "could not update surface metadata", error);
  }

  const command = await handleSharedCommand({
    runtime,
    harness,
    context,
    channelKind: event.kind,
    surfaceId: event.surfaceId,
    senderId: event.senderId,
    isOwner: owner,
    conversationId,
    conversation,
    chatType: event.chatType ?? "p2p",
    text: event.text,
  });
  if (command.handled) {
    if (command.reply !== undefined && command.reply.length > 0) {
      await deliverText(deps, event.surfaceId, command.reply);
    }
    return { handled: true, owner, conversation, conversationId };
  }
  const slot = enqueueTurn(conversationId);
  return { handled: false, owner, conversation, conversationId, slot };
}

function extensionOf(mimeType: string | undefined): string {
  if (mimeType === undefined) return "ogg";
  const lower = mimeType.toLowerCase();
  if (lower.includes("wav")) return "wav";
  if (lower.includes("mp3") || lower.includes("mpeg")) return "mp3";
  if (lower.includes("m4a") || lower.includes("mp4")) return "m4a";
  if (lower.includes("webm")) return "webm";
  return "ogg";
}

async function fetchMedia(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`media download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("media exceeds 8MB");
  return bytes;
}

function decodeData(data: string): Buffer {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  const payload = comma >= 0 ? data.slice(comma + 1) : data;
  return Buffer.from(payload, "base64");
}

async function resolveImage(image: { data?: string; url?: string; mimeType?: string }): Promise<{ data: string; mimeType: string } | undefined> {
  try {
    let bytes: Buffer;
    let mimeType = image.mimeType ?? "image/png";
    if (image.data !== undefined && image.data.length > 0) {
      if (image.data.startsWith("data:")) {
        const match = /^data:([^;,]+)/.exec(image.data);
        if (match?.[1] !== undefined) mimeType = match[1];
      }
      bytes = decodeData(image.data);
    } else if (image.url !== undefined && image.url.length > 0) {
      bytes = await fetchMedia(image.url);
      if (image.mimeType === undefined && /\.(jpe?g)(?:$|\?)/i.test(image.url)) mimeType = "image/jpeg";
    } else {
      return undefined;
    }
    if (bytes.byteLength > 8 * 1024 * 1024) {
      logError("channel", "image skipped: exceeds 8MB", { bytes: bytes.byteLength });
      return undefined;
    }
    return { data: bytes.toString("base64"), mimeType };
  } catch (error: unknown) {
    logError("channel", "could not resolve inbound image", error);
    return undefined;
  }
}

export async function buildUserContent(event: InboundEvent, owner: boolean): Promise<UserContent> {
  let text = event.text;
  if (event.chatType === "group" && !owner) {
    text = `${GROUP_MEMBER_INSTRUCTIONS}\n\n[群成员 ${event.senderId}] ${text}`;
  }
  const parts: Exclude<UserContent, string> = [];
  if (event.audio !== undefined) {
    try {
      const bytes = event.audio.data !== undefined ? decodeData(event.audio.data) : event.audio.url !== undefined ? await fetchMedia(event.audio.url) : undefined;
      if (bytes !== undefined) {
        const extension = event.audio.extension ?? extensionOf(event.audio.mimeType);
        const result = await transcribeAudio(bytes, extension);
        if (result.ok) parts.push({ type: "text", text: `[语音转写] ${result.text}` });
        else parts.push({ type: "text", text: `[语音转写失败] ${result.error}` });
      }
    } catch (error: unknown) {
      logError("channel", "could not transcribe inbound audio", error);
      parts.push({ type: "text", text: "[语音转写失败] 下载或转写音频出错" });
    }
  }
  for (const image of event.images ?? []) {
    const resolved = await resolveImage(image);
    if (resolved !== undefined) parts.push({ type: "image", data: resolved.data, mimeType: resolved.mimeType });
  }
  if (parts.length === 0) return text;
  return [{ type: "text", text }, ...parts];
}

/** Stage 3: wait for the queue slot, submit the input, wait for settlement (auto-continue once). */
export async function executeTurn(
  deps: ChannelPipelineDeps,
  event: InboundEvent,
  prepared: PreparedTurn,
): Promise<ExecutedTurn | undefined> {
  const { runtime } = deps;
  const conversation = prepared.conversation;
  const conversationId = prepared.conversationId;
  const slot = prepared.slot;
  if (conversation === undefined || conversationId === undefined) return undefined;
  if (slot !== undefined) {
    const lock = await slot.acquire();
    if (lock.status === "cancelled") {
      slot.done();
      return { conversation, conversationId, answer: "", cancelled: true };
    }
  }
  const requestId = event.key ?? `${event.kind}:${event.id}`;
  try {
    const content = await buildUserContent(event, prepared.owner);
    turnStarted(conversationId);
    const submission = await conversation.submit({ type: "input", content, requestId }, context);
    let settled = await submission.wait(context);
    const firstEntry = settled.entry;
    if (settled.reason === "turn_limit") {
      const continued = await conversation.submit({ type: "continue", requestId: `continue:${requestId}` }, context);
      settled = await continued.wait(context);
    }
    let answer: string;
    if (settled.answer !== undefined) {
      const raw = await runtime.answerText(conversation, settled.answer, firstEntry);
      answer = raw.length > 0 ? raw : "（模型没有返回文本）";
    } else if (settled.reason === "aborted") {
      answer = "（任务已中断）";
    } else if (settled.status === "unanswered") {
      answer = `（模型没有返回文本：${settled.reason ?? "unanswered"}）`;
    } else {
      answer = "（模型没有返回文本）";
    }
    return { conversation, conversationId, answer, status: settled.status, reason: settled.reason, cancelled: false };
  } finally {
    turnEnded(conversationId);
    slot?.done();
  }
}

async function finalizeProgress(deps: ChannelPipelineDeps, progress: OutboundHandle | undefined, answer: string): Promise<void> {
  if (progress === undefined) return;
  try {
    if (progress.finish !== undefined) await progress.finish(answer);
    else await progress.update(answer, { final: true });
  } catch (error: unknown) {
    logError(deps.channel.kind, "could not finalize progress handle", error);
  }
}

/** Stage 4: chunk the answer according to the channel policy and deliver it. */
export async function settleTurn(
  deps: ChannelPipelineDeps,
  event: InboundEvent,
  executed: ExecutedTurn,
  progress?: OutboundHandle,
): Promise<void> {
  if (executed.cancelled || executed.answer.length === 0) {
    await finalizeProgress(deps, progress, executed.answer);
    return;
  }
  const policy = deps.channel.chunkPolicy;
  const chunks = policy.maxBytes !== undefined
    ? chunkTextByBytes(executed.answer, policy.maxBytes)
    : chunkTextByChars(executed.answer, policy.maxChars);
  try {
    for (const chunk of chunks) {
      await deliverText(deps, event.surfaceId, chunk);
    }
  } finally {
    await finalizeProgress(deps, progress, executed.answer);
  }
  if (typeof deps.runtime.turnPage === "function") {
    await deps.runtime.turnPage(executed.conversationId).catch((error: unknown) => {
      logError("handoff", "could not turn the page", error);
    });
  }
}

export async function runInboundPipeline(deps: ChannelPipelineDeps, event: InboundEvent): Promise<PipelineResult> {
  const authorized = await authorizeInbound(deps, event);
  if (!authorized.allowed) return { handled: false, owner: authorized.owner, reason: authorized.reason };
  try {
    const prepared = await prepareTurn(deps, event, authorized.owner);
    if (prepared.handled) return { handled: true, owner: authorized.owner, conversationId: prepared.conversationId };
    let progress: OutboundHandle | undefined;
    if (deps.createProgressHandle !== undefined) {
      try {
        progress = await deps.createProgressHandle(event.surfaceId, event);
        if (progress !== undefined) {
          await progress.update("处理中…").catch((error: unknown) => {
            logError(deps.channel.kind, "could not update progress handle", error);
          });
        }
      } catch (error: unknown) {
        logError(deps.channel.kind, "could not create progress handle", error);
        progress = undefined;
      }
    }
    const executed = await executeTurn(deps, event, prepared);
    if (executed === undefined) {
      await finalizeProgress(deps, progress, "");
      return { handled: false, owner: authorized.owner, reason: "no conversation" };
    }
    await settleTurn(deps, event, executed, progress);
    return {
      handled: true,
      owner: authorized.owner,
      conversationId: executed.conversationId,
      answer: executed.cancelled ? "" : executed.answer,
      reason: executed.cancelled ? "cancelled" : executed.reason,
    };
  } catch (error: unknown) {
    logError(deps.channel.kind, "inbound pipeline failed", error);
    await deliverText(deps, event.surfaceId, "处理消息时出错，请稍后再试。").catch((notifyError: unknown) => {
      logError(deps.channel.kind, "could not report pipeline failure", notifyError);
    });
    return { handled: false, owner: authorized.owner, reason: "error" };
  }
}

export { truncateLabel };

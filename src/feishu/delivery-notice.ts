import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { config } from "../config.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import type { FeishuIm } from "./gw.ts";
import { conversationForSurface } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { hold as holdForRetry } from "../core/outbox.ts";
import { proactiveOf, type ProactiveMode } from "../core/access.ts";
import { sniff } from "./metadata.ts";
import { card, noticeHeader } from "./card-builder.ts";
import { shortModelLabel } from "./card-markdown.ts";

export interface NoticeSupportDeps {
  im: FeishuIm;
  runtime: AgentRuntime;
  sendText: (chatId: string, text: string) => Promise<void>;
}

/** Media downloads, outbound notices and per-turn labels kept out of delivery's hot path. */
export function createNoticeSupport({ im, runtime, sendText }: NoticeSupportDeps) {
  async function downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ): Promise<Buffer | undefined> {
    try {
      const resource = (await im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      })) as unknown as {
        writeFile?: (path: string) => Promise<void>;
        getReadableStream?: () => NodeJS.ReadableStream;
      };
      if (typeof resource?.writeFile === "function") {
        const file = join(tmpdir(), `feishu-${fileKey}`);
        await resource.writeFile(file);
        const bytes = await readFile(file);
        await rm(file, { force: true });
        return bytes;
      }
      if (typeof resource?.getReadableStream === "function") {
        const chunks: Buffer[] = [];
        for await (const chunk of resource.getReadableStream()) chunks.push(Buffer.from(chunk as Buffer));
        return Buffer.concat(chunks);
      }
      logError("feishu", "unexpected resource shape", Object.keys(resource ?? {}).join(","));
    } catch (error) {
      logError("feishu", `resource download failed (${type})`, error);
    }
    return undefined;
  }

  async function downloadImage(
    messageId: string,
    fileKey: string,
  ): Promise<{ data: string; mimeType: string } | undefined> {
    const bytes = await downloadResource(messageId, fileKey, "image");
    if (bytes === undefined) return undefined;
    return { data: bytes.toString("base64"), mimeType: sniff(bytes) };
  }

  /** Does this text carry formatting that plain text would show as literal asterisks and pipes? */
  function noticeIsRich(text: string): boolean {
    return /(\*\*|`|^#|\|)/m.test(text);
  }

  /**
   * Extensions notify with the prose they were written in — a background pipeline reports in
   * markdown, with bold stage names and `code`. Sent as plain text the asterisks show up literally
   * and the structure is gone, so the first line becomes the header and the rest a card body.
   */
  /**
   * A notice is nobody's answer, so how loud it is depends on the chat: `off` drops it, `observe`
   * keeps it out of sight until `/outbox flush`, and `auto` (the default) sends it now. A notice that
   * cannot be delivered waits in the outbox instead of failing a background task that has already
   * done its work.
   */
  async function sendNotice(chatId: string, text: string): Promise<void> {
    const mode = await noticeMode(chatId);
    if (mode === "off") {
      log("feishu", "notice dropped by chat policy", { chatId, chars: text.length });
      return;
    }
    if (mode === "observe") {
      await holdForRetry(runtime.harness, context, { chatId, text, plain: true, paused: true }).catch((inner: unknown) =>
        logError("feishu", "could not hold the notice either", inner),
      );
      log("feishu", "notice held by chat policy", { chatId });
      return;
    }
    try {
      await sendNoticeNow(chatId, text);
    } catch (error) {
      logError("feishu", "notice could not be sent, holding it", error);
      await holdForRetry(runtime.harness, context, { chatId, text, plain: true }).catch((inner: unknown) =>
        logError("feishu", "could not hold the notice either", inner),
      );
    }
  }

  /** `auto` unless this chat said otherwise; a chat with no conversation yet is `auto`. */
  async function noticeMode(chatId: string): Promise<ProactiveMode> {
    const conversationId = conversationForSurface(chatId);
    if (conversationId === undefined) return "auto";
    return proactiveOf(runtime.harness, context, conversationId).catch(() => "auto" as ProactiveMode);
  }

  async function sendNoticeNow(chatId: string, text: string): Promise<void> {
    const [head = "", ...rest] = text.split("\n");
    const body = rest.join("\n").trim();
    const urgent = /^[🔴⚠️❌]/.test(head.trim());
    if ((body.length === 0 && !urgent) || (!noticeIsRich(body) && !urgent)) {
      await sendText(chatId, text);
      return;
    }
    await im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify(
          card(
            body.length > 0 ? body : head,
            undefined,
            undefined,
            noticeHeader(head),
          ),
        ),
      },
    });
  }

  async function turnContextLabel(
    conversationId: number,
    _chatId: string,
    workDir?: string,
  ): Promise<string | undefined> {
    const projectId = await runtime.projectOfConversation(conversationId).catch((error: unknown) => { logError("feishu", "could not read project for context label", error); return undefined; });
    if (projectId !== undefined) {
      const project = (await runtime.projects().catch((error: unknown) => {
        logError("feishu", "could not list projects for context label", error);
        return [];
      })).find((item) => item.id === projectId);
      if (project !== undefined && !project.builtin) return project.name;
    }
    const folder = workDir === undefined ? "" : basename(/^conv-\d+$/.test(basename(workDir)) && basename(dirname(workDir)) === ".worktrees" ? dirname(dirname(workDir)) : workDir);
    return folder.length > 0 && folder !== "workspace" ? folder : undefined;
  }

  async function turnModelInfo(
    turnAgent: { model?: { provider: string; modelId: string }; thinkingLevel?: string } | undefined,
  ): Promise<{ label: string; customTag?: string }> {
    const provider = turnAgent?.model?.provider ?? config.model.provider;
    const modelId = turnAgent?.model?.modelId ?? config.model.modelId;
    const thinking = turnAgent?.thinkingLevel ?? config.thinkingLevel;
    const shortId = shortModelLabel(modelId);
    const defaultModel = await runtime.defaultModel().catch((error: unknown) => { logError("feishu", "could not read default model for label", error); return undefined; });
    const defaultProvider = defaultModel?.provider ?? config.model.provider;
    const defaultId = defaultModel?.modelId ?? config.model.modelId;
    const defaultThinking = defaultModel?.thinkingLevel ?? config.thinkingLevel;
    const isCustom = provider !== defaultProvider || modelId !== defaultId || thinking !== defaultThinking;
    return {
      label: `${shortId} (${thinking})`,
      ...(isCustom ? { customTag: shortId } : {}),
    };
  }

  /**
   * Feishu's message create and reply take a `uuid` — one message per uuid within the hour it
   * remembers — but the SDK's types have not caught up with the field. This is all of that gap.
   */
  function withUuid<T extends object>(data: T, uuid: string): T {
    return { ...data, uuid } as T;
  }

  return { downloadResource, withUuid, downloadImage, noticeIsRich, sendNotice, noticeMode, sendNoticeNow, turnContextLabel, turnModelInfo };
}

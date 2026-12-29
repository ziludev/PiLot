import type * as Lark from "@larksuiteoapi/node-sdk";
import { transcribeAudio } from "../runtime/asr.ts";
import { sentCardText } from "../core/card-text.ts";
import { config } from "../config.ts";
import type { FeishuDelivery } from "./delivery.ts";
import type { FeishuIm } from "./gw.ts";
import {
  QUOTED_CACHE_MAX,
  QUOTED_TTL_MS,
  getBotOpenId,
  quoteBlock,
  quoteText,
  quotedCache,
  quotedParentId,
  senderName,
  threadDigest,
  writtenByApp,
  type IncomingMessage,
  type ParsedContent,
  type Quoted,
} from "./parsing.ts";
import { createThreadReadGuard } from "./state.ts";
import type { UserContent } from "./turn-queue.ts";
import { log, logError } from "../log.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";

const THREAD_UNSUPPORTED_TTL_MS = 24 * 60 * 60 * 1000;

export interface FeishuContentDeps {
  client: Lark.Client;
  im: FeishuIm;
  runtime: Pick<AgentRuntime, "harness">;
  downloadResource: FeishuDelivery["downloadResource"];
  downloadImage: FeishuDelivery["downloadImage"];
}

/**
 * Resolves inbound Feishu message context: quoted-message lookup, topic thread history digest,
 * audio transcription, and image attachment downloads.
 */
export function createFeishuContent(deps: FeishuContentDeps) {
  const { client, im, runtime, downloadResource, downloadImage } = deps;

  /** Parent messages already checked for "was this a reply to us", keyed by message id. */
  const quotedFromUs = new Map<string, boolean>();

  /**
   * A reply to one of our own messages is somebody talking to us; in a group that is how people
   * answer without re-typing an @. Only a real quote reply has a parent (in a topic the parent is
   * the topic root), so this stays a cheap check.
   */
  async function quoteIsOurs(parentId: string | undefined): Promise<boolean> {
    if (parentId === undefined) return false;
    const known = quotedFromUs.get(parentId);
    if (known !== undefined) return known;
    let ours = false;
    try {
      const response = await im.message.get({ path: { message_id: parentId } });
      const sender = response?.data?.items?.[0]?.sender as
        | { id?: string; open_bot_id?: string; sender_type?: string }
        | undefined;
      ours = writtenByApp(sender, config.feishu.appId, getBotOpenId());
    } catch (error: unknown) {
      logError("feishu", "could not check quoted message sender", error);
      return false;
    }
    if (quotedFromUs.size > 200) quotedFromUs.clear();
    quotedFromUs.set(parentId, ours);
    return ours;
  }

  /** "unsupported" is retried after a TTL in case the app's scopes are fixed later. */
  const threadRead = createThreadReadGuard(THREAD_UNSUPPORTED_TTL_MS);
  /** Newest create_time we have already shown the model, per thread, so a turn does not re-send them. */
  const threadSeen = new Map<string, number>();

  /**
   * What was said in this topic since we last looked. Cursor is in memory: after a restart the last
   * few lines ride along once more, which beats losing a topic's context to a redeploy.
   */
  async function readThreadDigest(
    message: NonNullable<IncomingMessage["message"]>,
  ): Promise<string> {
    const threadId = message.thread_id ?? "";
    if (threadId.length === 0) return "";
    if (threadRead.blocked()) return "";
    // Not one of the five operations the gateway owns: this is a read-only history page for the
    // digest, and it stays on the SDK even in gateway mode.
    const response = await client.im.message
      .list({
        params: {
          container_id_type: "thread",
          container_id: threadId,
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
          with_sender_name: true,
        },
      })
      .catch((error: unknown) => {
        // Reading a group's messages needs its own scope; without it every turn would log the same
        // failure, so say it once and stop asking.
        if (JSON.stringify(error).includes("im:message.group_msg")) {
          threadRead.markUnsupported();
          log("feishu", "cannot read topic history: the app is missing the im:message.group_msg scope", {});
        } else {
          logError("feishu", "could not read the topic", error);
        }
        return undefined;
      });
    const items = response?.data?.items ?? [];
    if (items.length === 0) return "";
    let newest = threadSeen.get(threadId) ?? 0;
    for (const item of items) newest = Math.max(newest, Number(item?.create_time ?? 0));
    const seen = threadSeen.get(threadId) ?? 0;
    threadSeen.set(threadId, newest);
    if (threadSeen.size > 64) threadSeen.delete(threadSeen.keys().next().value as string);
    // create_time is a millisecond epoch string; take what is newer than the last look.
    const fresh = items.filter((item) => Number(item?.create_time ?? 0) > seen);
    const digest = threadDigest(fresh, { current: message.message_id ?? "" });
    if (digest.length > 0) {
      log("feishu", "topic context attached", { lines: fresh.length });
    }
    return digest;
  }

  /** One quoted message by id; undefined when it cannot be read (deleted, no scope, gone). */
  async function readQuoted(parentId: string): Promise<Quoted | undefined> {
    const hit = quotedCache.get(parentId);
    if (hit !== undefined && Date.now() - hit.at < QUOTED_TTL_MS) return hit.value;
    // `im` goes through feishu-gw, which answers with the sender only — no type, no body — so every
    // quote used to arrive as "（没有可读的文字）". Message history is the one call the SDK keeps.
    const response = await client.im.message
      .get({
        path: { message_id: parentId },
        // Without `user_card_content` Feishu hands back the 2.0 placeholder
        // ("请升级至最新版本客户端"): the card's words are lost on every quote of somebody
        // else's card. With it the body is the card as the reader sees it (elements[].content +
        // header.title), which quoteText() already walks.
        params: { card_msg_content_type: "user_card_content" },
      })
      .catch((error: unknown) => {
        logError("feishu", "could not read the quoted message", error);
        return undefined;
      });
    const item = response?.data?.items?.[0];
    // Our own cards read back as a placeholder, so the text we sent is the copy that counts.
    const stored = await sentCardText(runtime.harness, context, parentId);
    const value: Quoted | undefined =
      item !== undefined && item.deleted === true
        ? undefined
        : item === undefined && stored === undefined
          ? undefined
          : {
              who:
                stored !== undefined || item?.sender?.sender_type === "app"
                  ? "bot"
                  : ((await senderName(String(item?.sender?.id ?? "")).catch((error: unknown) => {
                      logError("feishu", "could not resolve quoted sender name", error);
                      return undefined;
                    })) ??
                    `ou_${String(item?.sender?.id ?? "?").slice(-6)}`),
              text:
                stored !== undefined
                  ? stored.slice(0, 1_200)
                  : quoteText(
                      item?.msg_type ?? "",
                      item?.body?.content ?? "",
                      // The API's mentions carry the open_id as a string; ours carry it one level down.
                      (item?.mentions ?? []).map((mention: { key?: string; name?: string; id?: string }) => ({
                        key: mention.key,
                        name: mention.name,
                        id: { open_id: mention.id },
                      })),
                    ),
            };
    quotedCache.set(parentId, { at: Date.now(), value });
    if (quotedCache.size > QUOTED_CACHE_MAX) {
      const oldest = quotedCache.keys().next().value;
      if (oldest !== undefined) quotedCache.delete(oldest);
    }
    return value;
  }

  async function buildUserContent(
    message: NonNullable<IncomingMessage["message"]>,
    parsed: ParsedContent,
    speaker?: string,
  ): Promise<UserContent> {
    /** Who is talking, on its own line, so a long turn does not read as the assistant's own. */
    const tag = (text: string): string => (speaker === undefined ? text : `${speaker} ${text}`);
    // A reply carries the id of the message it answers, never its text: "这个怎么改" needs the quote.
    const quotedId = quotedParentId(message);
    const quoted = quotedId.length > 0 ? await readQuoted(quotedId) : undefined;
    if (quoted !== undefined) log("feishu", "quoted message attached", { id: quotedId.slice(-8), chars: quoted.text.length });
    // A topic's back-and-forth never reaches us as events, so pull it in alongside the reply.
    const topic = await readThreadDigest(message);
    const withQuote = (text: string): string =>
      tag(`${topic}${quoted === undefined ? "" : quoteBlock(quoted)}${text}`);
    if (parsed.audioKey !== undefined) {
      const bytes = await downloadResource(message.message_id ?? "", parsed.audioKey, "file");
      if (bytes === undefined) return withQuote(`${parsed.text}\n（语音下载失败）`.trim());
      const asr = await transcribeAudio(bytes, "opus");
      if (!asr.ok) return withQuote(`${parsed.text}\n（语音转写失败：${asr.error}）`.trim());
      if (asr.text.length === 0) return withQuote(`${parsed.text}\n（语音里没听出内容）`.trim());
      return withQuote(`[语音转写] ${asr.text}${parsed.text.length > 0 ? `\n（随语音附带的文字）${parsed.text}` : ""}`);
    }
    if (parsed.imageKeys.length === 0) return withQuote(parsed.text);
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    for (const key of parsed.imageKeys.slice(0, 3)) {
      const image = await downloadImage(message.message_id ?? "", key);
      if (image !== undefined) images.push({ type: "image" as const, ...image });
      else log("feishu", "image could not be downloaded", { key });
    }
    if (images.length === 0) {
      return withQuote(`${parsed.text}\n（图片下载失败，只看到文字）`.trim());
    }
    // Anchor the model on the picture: without this it tends to keep talking about
    // whatever the previous turns were about and treat the image as decoration.
    const who = speaker === undefined ? config.feishu.ownerName : speaker;
    const hint = `${who} 发来 ${images.length} 张图片，先依据图片内容回答，图片是这条消息的主体`;
    const caption = parsed.text.length > 0 ? `${hint}\n${parsed.text}` : `${hint}\n看看这张图，告诉我重点。`;
    return [{ type: "text" as const, text: withQuote(caption) }, ...images];
  }

  return { quoteIsOurs, buildUserContent };
}

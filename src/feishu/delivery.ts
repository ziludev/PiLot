import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { config } from "../config.ts";
import { markTree, touchedSince } from "../git/changes.ts";
import { retryTransient } from "./gw.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import type { FeishuIm } from "./gw.ts";
import { watchLive, type LiveSnapshot } from "../live.ts";
import { advance, stepCount, type Trail } from "../steps.ts";
import { composeAnswer, type AnswerBlock } from "../answer.ts";
import { conversationForSurface } from "../channel.ts";
import { log, logError } from "../log.ts";
import { rememberCardText } from "../card-text.ts";
import { recordVerdict } from "../verdicts.ts";
import { hold as holdForRetry, sendKey, type OutboxEntry } from "../outbox.ts";
import { SurfaceMetaDoc } from "../surface-meta.ts";
import { type CardPhase } from "../cards.ts";
import { type TurnDetails } from "../details.ts";
import { takeDecisions } from "../decisions.ts";
import { callHints, stageLine, subAgentStagesSince } from "../activity.ts";
import { doneVerdict, takeDone } from "../done.ts";
import { turnEnded, turnStarted } from "../turn-lifecycle.ts";
import { proactiveOf, type ProactiveMode } from "../access.ts";
import { sniff } from "./metadata.ts";
import { type CardButton, type CardHeaderTag, type CardHeader, type CardExtras, WORKING_HEADER, CARD_BRAND, shortModelLabel, verdictHeader, REACTION_WORKING, REACTION_DONE, stopReason, stripInlineCode, card, splitAnswerForCards, inQuietHours, shouldPingDone, noticeHeader } from "./card-builder.ts";
import { touchedLine, larkClient } from "./parsing.ts";
import { enqueueTurn } from "./turn-queue.ts";
import { isWithdrawnError, patchBackoffMs, serializePatch, renderLive, patchRetryDelay } from "./live-card.ts";
import { idNumber } from "../ids.ts";
import { attachFullViewMeta } from "../views.ts";

export interface FeishuDeliveryDeps {
  activeLiveCards: Map<number, { cardId: string; at: number; setStatus(text: string): void; clearStatus(): void }>;
  im: FeishuIm;
  runtime: AgentRuntime;
  threadForChat: (chatId: string) => Promise<boolean>;
}

export type FeishuDelivery = ReturnType<typeof createFeishuDelivery>;

export function createFeishuDelivery({ activeLiveCards, im, runtime, threadForChat }: FeishuDeliveryDeps) {
  async function sendText(chatId: string, text: string): Promise<void> {
    await im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
    });
  }

  /**
   * Straight to Feishu, past feishu-gw. The gateway is the half that fails, so a delivery that must
   * survive it — the watchdog's outage notice, an answer whose every other route went through the
   * gateway — uses the SDK client directly.
   */
  async function sendTextDirect(chatId: string, text: string): Promise<void> {
    const response = await larkClient().im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
    });
    if ((response?.code ?? 0) !== 0) throw new Error(response?.msg ?? "direct send refused");
  }

  /**
   * A card when there is no message to reply to — text would show `**bold**` and `|` as they are.
   * Returns the message id: a routine created the card itself, so it has to name it to patch it.
   */
  async function sendMarkdown(
    chatId: string,
    markdown: string,
    meta?: string,
    header?: CardHeader,
    buttons?: CardButton[],
    details?: Omit<TurnDetails, "at">,
    extras?: CardExtras,
  ): Promise<string | undefined> {
    const response = await im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify(card(markdown, meta, buttons, header, details, extras)),
      },
    });
    const messageId = (response as { data?: { message_id?: unknown } } | undefined)?.data?.message_id;
    if (typeof messageId === "string") void rememberCardText(runtime.harness, context, messageId, markdown);
    return typeof messageId === "string" ? messageId : undefined;
  }

  /**
   * A message for a turn that may be over: reply to what was asked, inside its topic when it had one.
   * Posting to the chat instead put a recovered answer outside the topic, and as a second copy of an
   * answer the live turn had already delivered.
   */
  /** Replies with a card, not text: a recovered answer carries markdown, and as plain text the
   * `**bold**` and `| tables |` arrived unrendered. */
  async function replyOrSend(
    chatId: string,
    messageId: string | undefined,
    thread: boolean | undefined,
    markdown: string,
    meta?: string,
    header?: CardHeader,
    buttons?: CardButton[],
    details?: Omit<TurnDetails, "at">,
    extras?: CardExtras,
  ): Promise<void> {
    if (messageId === undefined) {
      await sendMarkdown(chatId, markdown, meta, header, buttons, details, extras);
      return;
    }
    const response = await im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: "interactive",
        content: JSON.stringify(card(markdown, meta, buttons, header, details, extras)),
        ...(thread === true ? { reply_in_thread: true } : {}),
      },
    });
    const sentId = (response as { data?: { message_id?: unknown } } | undefined)?.data?.message_id;
    if (typeof sentId === "string") void rememberCardText(runtime.harness, context, sentId, markdown);
  }

  /** Patch a card to content the caller built itself (a settled approval card keeps its request
   *  body; rebuilding it from markdown would lose the tool block and the frozen buttons). */
  async function patchCardContent(messageId: string, content: string, text: string): Promise<void> {
    if (text.length > 0) void rememberCardText(runtime.harness, context, messageId, text);
    const response = await serializePatch<{ code?: number; msg?: string }>(messageId, () =>
      im.message.patch({ path: { message_id: messageId }, data: { content } }),
    );
    if (response?.code !== 0) {
      throw new Error(`patch failed: ${response?.code} ${response?.msg ?? ""}`);
    }
  }

  async function patchCard(
    messageId: string,
    markdown: string,
    meta?: string,
    buttons?: CardButton[],
   
header?: CardHeader,
    details?: Omit<TurnDetails, "at">,
    keepText = true,
    extras?: CardExtras,
  ): Promise<void> {
    const content = JSON.stringify(card(markdown, meta, buttons, header, details, extras));
    // Streaming frames pass `keepText: false`: they are shown for seconds and a doc write per
    // frame is not worth it — the final patch is the one a quote would hit.
    await patchCardContent(messageId, content, keepText ? markdown : "");
  }

  /**
   * Final answer delivery: patch the streaming card, and if that fails for any
   * reason send the answer as a plain message so it is never lost behind a
   * stranded "thinking" card.
   */
  /**
   * A card patch raises no Feishu notification: someone who read "处理中" and put the
   * phone down would never learn the run finished. One short message does.
   */
  async function pingDone(
    chatId: string,
    messageId: string,
    markdown: string,
    options: { thread?: boolean; urgent?: boolean },
  ): Promise<void> {
    // A "finished" note can wait until morning; "the routine failed" cannot, or the owner learns
    // at breakfast that last night's job died. Severity decides unless the caller is explicit.
    const urgent = options.urgent ?? /^[🔴❌⚠️⏸️⏳]/.test(markdown.trim());
    if (!urgent && inQuietHours(config.feishu.quietHours)) {
      log("feishu", "done ping suppressed during quiet hours", { chatId });
      return;
    }
    try {
      await im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "text",
          content: JSON.stringify({ text: markdown }),
          ...(options.thread === true ? { reply_in_thread: true } : {}),
        },
      });
      log("feishu", "done ping sent", { chatId, chars: markdown.length });
    } catch (error) {
      if (isWithdrawnError(error)) {
        log("feishu", "done ping skipped on withdrawn message", { chatId, messageId });
        return;
      }
      logError("feishu", "could not send done ping", error);
    }
  }

  /**
   * Notes of a card that has settled, waiting for that card's answer.
   *
   * The card and the answer are built in two places that never see each other's locals: the live
   * card owns the turn's paragraphs, `deliverAnswer` owns the text that replaces it. Keying on the
   * card id is what lets the answer carry the reasoning without threading an argument through ten
   * call sites. Bounded because a turn that ends without an answer (a timeout, a crash) never
   * consumes its entry.
   */
  async function deliverAnswer(
    chatId: string,
    cardId: string,
    markdown: string,
    meta: string,
    buttons?: CardButton[],
    header?: CardHeader,
    details?: Omit<TurnDetails, "at">,
    replyContext?: { replyTo?: string; thread?: boolean },
    extras?: CardExtras,
  ): Promise<void> {
    const body = markdown;
    const chunks = splitAnswerForCards(body);
    const finalMeta = chunks.length > 1 ? attachFullViewMeta(meta, header?.title ?? "完整回复", body) : meta;
    const primary = chunks[0] ?? body;
    const primaryButtons = chunks.length === 1 ? buttons : undefined;
    const primaryDetails = chunks.length === 1 ? details : undefined;
    const primaryMeta = chunks.length === 1 ? finalMeta : "";
    const primaryExtras = chunks.length === 1 ? extras : undefined;
    let patched = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await patchCard(cardId, primary, primaryMeta, primaryButtons, header, primaryDetails, true, primaryExtras);
        log("feishu", "final card patched", { chatId, cardId, chars: markdown.length, chunks: chunks.length, attempts: attempt + 1 });
        patched = true;
        break;
      } catch (error) {
        const delay = patchRetryDelay(attempt, error);
        if (delay === undefined) {
          logError("feishu", `final card patch failed after ${attempt + 1} attempt(s)`, error);
          break;
        }
        log("feishu", "final card patch failed, retrying", {
          attempt: attempt + 1,
          inMs: delay,
          error: (error as Error)?.message ?? String(error),
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    if (!patched && primaryDetails !== undefined) {
      // A patch can be refused for the step panel alone: one tool output that happens to contain
      // something Feishu reads as an image gets the whole card rejected even though the words are
      // fine. Retry with the answer only — the text is already on the card, so falling back would
      // be sending the same answer twice (which is exactly what the owner sees: a stranded card
      // plus a duplicate below it).
      try {
        await patchCard(cardId, primary, primaryMeta, primaryButtons, header, undefined, true, primaryExtras);
        log("feishu", "final card patched without step panel", { chatId, cardId, chars: markdown.length });
        patched = true;
      } catch (error) {
        logError("feishu", "final card patch without step panel failed", error);
      }
    }
    if (patched) {
      for (let index = 1; index < chunks.length; index += 1) {
        const isLast = index === chunks.length - 1;
        await replyOrSend(
          chatId,
          replyContext?.replyTo ?? cardId,
          replyContext?.thread,
          chunks[index]!,
          isLast ? finalMeta : undefined,
          header,
          isLast ? buttons : undefined,
          isLast ? details : undefined,
          isLast ? extras : undefined,
        ).catch((error) => logError("feishu", "continuation card failed", error));
      }
      return;
    }
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        const isLast = index === chunks.length - 1;
        await sendMarkdown(
          chatId,
          chunks[index]!,
          isLast ? finalMeta : undefined,
          header,
          isLast ? buttons : undefined,
          isLast ? details : undefined,
          isLast ? extras : undefined,
        );
      }
      log("feishu", "answer sent as its own card after a failed patch");
    } catch (error) {
      logError("feishu", "card fallback failed, sending text", error);
      try {
        await sendText(chatId, stripInlineCode(body));
      } catch (inner) {
        logError("feishu", "plain text fallback failed, sending direct", inner);
        await sendTextDirect(chatId, stripInlineCode(body)).catch(async (last: unknown) => {
          logError("feishu", "direct send failed too, holding the answer for retry", last);
          await holdForRetry(runtime.harness, context, {
            chatId,
            text: body,
            plain: false,
            meta,
            header,
            ...(buttons === undefined ? {} : { buttons }),
            ...(replyContext?.replyTo === undefined ? {} : { replyTo: replyContext.replyTo }),
            ...(replyContext?.thread === undefined ? {} : { thread: replyContext.thread }),
          }).catch(
            (inner: unknown) => logError("feishu", "could not hold the answer either", inner),
          );
        });
      }
    }
  }

  async function replyCard(
    messageId: string,
    markdown: string,
    meta?: string,
    options: { thread?: boolean; mention?: string; buttons?: CardButton[]; header?: CardHeader; extras?: CardExtras } = {},
  ): Promise<string | undefined> {
    const body = options.mention === undefined ? markdown : `<at id=${options.mention}></at> ${markdown}`;
    const response = await retryTransient<{ data?: { message_id?: string } }>(() =>
      im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "interactive",
          content: JSON.stringify(card(body, meta, options.buttons, options.header, undefined, options.extras)),
          // Group replies stay in one thread: the timeline stays readable and the
          // thread itself becomes the conversation (our fork logic keys on thread_id).
          ...(options.thread === true ? { reply_in_thread: true } : {}),
        },
      }),
    );
    return response?.data?.message_id;
  }

  /** A plain-text reply: same thread rule as cards, so a command answer lands where it was typed. */
  async function replyText(
    messageId: string,
    text: string,
    options: { thread?: boolean; mention?: string } = {},
  ): Promise<void> {
    const body = options.mention === undefined ? text : `<at id=${options.mention}></at> ${text}`;
    await retryTransient(() =>
      im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "text",
          content: JSON.stringify({ text: body }),
          ...(options.thread === true ? { reply_in_thread: true } : {}),
        },
      }),
    );
  }

  /**
   * The 👀 mark, added the moment a turn takes the message and removed (or replaced by ✅) when it
   * settles. Best effort by design: a missing scope or a deleted message must not fail a turn that
   * has nothing to do with emoji.
   */
  async function markWorking(messageId: string): Promise<string | undefined> {
    try {
      const response = await im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: REACTION_WORKING } },
      });
      return response?.data?.reaction_id as string | undefined;
    } catch (error) {
      if (isWithdrawnError(error)) {
        log("feishu", "could not stamp withdrawn message", { messageId });
        return undefined;
      }
      logError("feishu", "could not stamp the message", error);
      return undefined;
    }
  }

  /**
   * Settling: the tick replaces 👀 only when the turn answered. A failed turn keeps no mark at all —
   * its card already says what went wrong, and a ✅ over a failure is the one lie nobody forgives.
   */
  async function settleMark(messageId: string, reactionId: string, answered: boolean): Promise<void> {
    try {
      await im.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } });
      if (!answered) return;
      await im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: REACTION_DONE } },
      });
    } catch (error) {
      if (isWithdrawnError(error)) {
        log("feishu", "could not settle mark on withdrawn message", { messageId });
        return;
      }
      logError("feishu", "could not settle the mark", { messageId, answered, error });
    }
  }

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
    chatId: string,
    workDir?: string,
  ): Promise<string | undefined> {
    const projectId = await runtime.projectOfConversation(conversationId).catch((error: unknown) => { logError("feishu", "could not read project for context label", error); return undefined; });
    if (projectId !== undefined) {
      const project = (await runtime.projects().catch(() => [])).find((item) => item.id === projectId);
      if (project !== undefined && !project.builtin) return project.name;
    }
    const chatTitle = (await runtime.harness.snapshot(SurfaceMetaDoc, context).catch((error: unknown) => { logError("feishu", "could not snapshot surface meta for context label", error); return undefined; }))?.surfaces[chatId]?.title;
    if (chatTitle !== undefined && chatTitle.trim().length > 0) return chatTitle.trim();
    const folder = workDir === undefined ? "" : basename(workDir);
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
   * A routine's turn. Same skeleton as a message turn — card, queue slot, submission, answer in the
   * card — minus everything that only makes sense for a message that arrived: no reply chain, no
   * quote, no thread, no mention, no images, no read-only correction. A routine fires with nobody
   * watching, so the card *is* the answer; a failure has to be visible on it, never only in a log.
   */
  async function runRoutineTurn(chatId: string, instruction: string, key: string): Promise<boolean> {
    if (!chatId.startsWith("oc_") && !chatId.startsWith("on_")) {
      log("feishu", "routine skipped a surface that is not a chat", { surfaceId: chatId });
      return false;
    }
    const conversation = await runtime.conversationFor(chatId);
    const budget = await runtime.budget(chatId);
    if (!budget.allowed) {
      await sendNotice(
        chatId,
        `⏰ 定时任务没跑：今日额度已用完（$${budget.spentToday.toFixed(2)} / $${budget.limit.toFixed(2)}）。`,
      ).catch((error) => logError("feishu", "could not report an exhausted budget", error));
      return false;
    }

    const startedAt = Date.now();
    const digest =
      instruction
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("⏰")) ?? "定时任务";
    const cardId = await sendMarkdown(
      chatId,
      "⏳ 定时任务开跑…",
      undefined,
      {
        title: `${CARD_BRAND} · 定时任务`,
        template: "blue",
        subtitle: digest.slice(0, 80),
        icon: { token: "time_outlined", color: "blue" },
        tags: [{ text: "routine", color: "blue" }],
      },
    );
    if (cardId === undefined) {
      log("feishu", "routine card creation failed, skipping the turn", { chatId });
      return false;
    }
    log("feishu", "routine card created", { chatId, cardId, key });

    const card = liveCard(conversation, cardId, "", startedAt, digest.slice(0, 80));
    card.stall(300_000);
    const slot = enqueueTurn(idNumber(conversation.id));
    if (slot.queued) {
      card.setStatus("⏸️ 排队中 · 上一条还在跑");
      await slot.wait;
      if (slot.cancelled()) {
        // Dropped on purpose: a routine has a next period, so skipping this fire loses nothing.
        slot.done();
        await card.finish();
        await deliverAnswer(
          chatId,
          cardId,
          "这一轮定时任务在排队时被撤掉了，下个周期照常。",
          "🗑️ 撤销",
          undefined,
          verdictHeader({ template: "grey", title: "已撤销" }, { subtitle: digest.slice(0, 80) }),
        ).catch((error: unknown) => { logError("feishu", "could not deliver cancelled routine notice", error); return undefined; });
        return false;
      }
      card.clearStatus();
    }

    try {
      // The key carries the scheduled instant, so a fire retried after a crash dedupes instead of
      // running the same routine twice.
      const turnAgent = await conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read agent for routine", error); return undefined; });
      const workDir = turnAgent?.cwd ?? config.workspace;
      const treeMark = await markTree(workDir).catch((error: unknown) => { logError("feishu", "could not mark worktree for routine", error); return undefined; });
      turnStarted(idNumber(conversation.id));
      const submission = await conversation.submit({ type: "input", content: instruction, requestId: key }, context);
      await card.start();
      const settled = await submission.wait(context);
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      log("feishu", "routine turn settled", {
        chatId,
        status: settled.status,
        reason: settled.reason ?? null,
        seconds,
      });
      const decisions = takeDecisions(String(conversation.id));
      const claim = takeDone(String(conversation.id));
      if (claim !== undefined) {
        decisions.push({
          at: claim.at,
          kind: "stop",
          text: `声明：${claim.met ? "目标达成" : "目标未达成"} — ${claim.why}`,
        });
        // A routine's outcome belongs in the morning digest like any other turn: it is the only
        // place the owner finds out an unattended job has been quietly failing.
        await recordVerdict(runtime.harness, context, {
          chat: chatId,
          met: claim.met,
          why: claim.why,
          seconds,
          ...(settled.reason === undefined ? {} : { reason: settled.reason }),
        });
      }
      if (settled.reason !== undefined) {
        decisions.push({ at: Date.now(), kind: "stop", text: `结束：${settled.reason}` });
      }
      await card.finish();

      const modelInfo = await turnModelInfo(turnAgent);
      const subtitle = digest.slice(0, 80);
      const customModelTags: CardHeaderTag[] | undefined =
        modelInfo.customTag === undefined ? undefined : [{ text: modelInfo.customTag, color: "indigo" }];
      const routineDetails =
        decisions.length === 0 ? undefined : { steps: [], seconds, costUsd: 0, decisions, model: modelInfo.label };
      if (settled.status === "done" && settled.answer !== undefined) {
        const answer = await runtime.answerText(conversation, settled.answer, settled.entry);
        const blocks = await runtime
          .answerBlocks(conversation, settled.answer, settled.entry)
          .catch(() => [] as AnswerBlock[]);
        const text = blocks.length > 0 ? composeAnswer(blocks) : answer || "（模型没有返回文本）";
        const touched = treeMark === undefined ? [] : await touchedSince(workDir, treeMark).catch(() => []);
        // One line under the card, and only when there is something to say: what changed on disk.
        // The tool count and the clock said nothing the reader could act on.
        const meta = touchedLine(touched);
        const baseHeader =
          claim === undefined ? { template: "green" as const, title: "✅ 定时任务跑完了" } : doneVerdict(claim);
        const failedClaim = claim?.met === false;
        await deliverAnswer(
          chatId,
          cardId,
          text,
          meta,
          undefined,
          verdictHeader(baseHeader, {
            subtitle,
            elapsedMs: seconds * 1000,
            icon: { token: failedClaim ? "warning_outlined" : "yes_outlined", color: failedClaim ? "orange" : "green" },
            extraTags: customModelTags,
          }),
          routineDetails,
          undefined,
          { callout: failedClaim ? "orange-50" : "green-50" },
        );
        if (claim?.met === false) {
          await pingDone(chatId, cardId, `⚠️ 定时任务目标未达成 · ${seconds}s`, {
            thread: await threadForChat(chatId),
          });
        } else if (shouldPingDone(config.feishu.donePingSeconds, seconds * 1000)) {
          await pingDone(chatId, cardId, `✅ 定时任务跑完了 · ${seconds}s`, {
            thread: await threadForChat(chatId),
          });
        }
        return true;
      }
      await deliverAnswer(
        chatId,
        cardId,
        `这轮没跑完：${stopReason(settled.reason)}`,
        "",
        undefined,
        verdictHeader({ template: "orange", title: "定时任务没跑完" }, {
          subtitle,
          elapsedMs: seconds * 1000,
          icon: { token: "warning_outlined", color: "orange" },
          extraTags: customModelTags,
        }),
        routineDetails,
        undefined,
        { callout: "orange-50" },
      );
      await pingDone(chatId, cardId, `⚠️ 定时任务没跑完（${stopReason(settled.reason)}） · ${seconds}s`, {
        thread: await threadForChat(chatId),
      });
      return false;
    } catch (error) {
      logError("feishu", "routine turn failed", error);
      await deliverAnswer(
        chatId,
        cardId,
        `定时任务出错：${(error as Error)?.message ?? String(error)}`,
        "",
        undefined,
        verdictHeader({ template: "red", title: "定时任务失败" }, {
          subtitle: digest.slice(0, 80),
          icon: { token: "warning_outlined", color: "red" },
        }),
        undefined,
        undefined,
        { callout: "red-50" },
      ).catch((error: unknown) => { logError("feishu", "could not deliver routine failure card", error); return undefined; });
      await pingDone(chatId, cardId, `❌ 定时任务失败：${(error as Error)?.message ?? String(error)}`.slice(0, 140), {
        thread: await threadForChat(chatId),
      });
      return false;
    } finally {
      slot.done();
      turnEnded(idNumber(conversation.id));
    }
  }

  /**
   * Feishu's message create and reply take a `uuid` — one message per uuid within the hour it
   * remembers — but the SDK's types have not caught up with the field. This is all of that gap.
   */
  function withUuid<T extends object>(data: T, uuid: string): T {
    return { ...data, uuid } as T;
  }

  /**
   * One outbox entry on its way. A card by default: the held text is markdown, and as plain text its
   * tables and bold arrive as characters.
   */
  async function sendHeld(entry: OutboxEntry): Promise<void> {
    if (entry.patchCardId !== undefined) {
      await patchCardContent(entry.patchCardId, entry.text, entry.meta ?? "");
      log("feishu", "held card patch delivered", { chatId: entry.chatId, cardId: entry.patchCardId, attempts: entry.attempts });
      return;
    }
    const content = entry.plain
      ? JSON.stringify({ text: entry.text })
      : JSON.stringify(card(entry.text, entry.meta, entry.buttons, entry.header));
    const msgType = entry.plain ? "text" : "interactive";
    // The entry's id travels as Feishu's uuid: one message per id within the hour Feishu remembers
    // it, so a retry cannot post a second copy of an answer Feishu already took.
    const uuid = sendKey(entry.id);
    const response =
      entry.replyTo === undefined
        ? await im.message.create({
            params: { receive_id_type: "chat_id" },
            data: withUuid({ receive_id: entry.chatId, msg_type: msgType, content }, uuid),
          })
        : await im.message.reply({
            path: { message_id: entry.replyTo },
            data: withUuid({ msg_type: msgType, content, ...(entry.thread === true ? { reply_in_thread: true } : {}) }, uuid),
          });
    if ((response?.code ?? 0) !== 0) {
      throw new Error(`outbox send refused: ${response?.code} ${response?.msg ?? ""}`);
    }
    if (!entry.plain) log("feishu", "held message delivered", { chatId: entry.chatId, attempts: entry.attempts });
  }
  function liveCard(
    conversation: Awaited<ReturnType<AgentRuntime["conversationFor"]>>,
    cardId: string,
    prompt: string,
    startedAt: number,
    subtitle?: string,
  ) {
    // The card's clock: seconds since the turn started, the same number /status would show.
    const age = (): string => `${Math.round((Date.now() - startedAt) / 1000)}s`;
    let phase: CardPhase = "live";
    let last: LiveSnapshot | undefined;
    let trail: Trail = { rounds: [], since: Date.now() };
    // A subtitle someone else is writing: queued, stalled. Empty means "show the working line".
    let status = "";
    // Stall warnings keep their hourglass but must re-read the live age on every paint.
    let stalledAfterMs: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let watcher: Awaited<ReturnType<typeof watchLive>> | undefined;
    let streamErrors = 0;
    // The first three failures are logged in full because each carries a different Feishu code; the
    // rest only raise the count. On 2026-12-11 that cap made an incident look like "3 rejected
    // patches" when it was 51 — the summary line at recovery is what keeps the number honest.
    let streamErrorSuppressed = 0;
    let quietTotal = 0;
    let finished = false;
    const tools = new Set<string>();

    // Which stage of a pipeline is running, if one is. The work happens in child conversations, so
    // the card asks the store — but not on every patch: a token-by-token stream would open a
    // connection per token.
    let stages: string[] = [];
    let stagesAt = 0;
    // `bash` five times in a row is what a turn here actually looks like, and the live document
    // names the tool but not what it ran: the arguments are in the transcript, keyed by call id.
    // One lookup per call id, remembered for the turn — the card is painted far more often than
    // calls are made.
    const hints = new Map<string, string>();
    const hintFor = (live: LiveSnapshot): string | undefined => {
      const callIds = live.callIds ?? [];
      const missing = callIds.filter((id) => !hints.has(id));
      if (missing.length > 0) {
        let found: Record<string, string> = {};
        try {
          found = callHints(config.dbPath, idNumber(conversation.id), missing);
        } catch {
          // A card that cannot read the arguments is still a card; it just says `bash`.
        }
        for (const id of missing) {
          // Remember the miss too: a call id whose arguments are not in the transcript yet must
          // not be looked up on every patch.
          hints.set(id, found[id] ?? "");
        }
      }
      // Only when the round is one call: two calls in a round are two commands, and putting the
      // first one's arguments next to both names would mislabel the second.
      if (callIds.length !== 1) return undefined;
      const hint = hints.get(callIds[0] as string) ?? "";
      return hint.length === 0 ? undefined : hint;
    };
    const refreshStages = (): void => {
      const now = Date.now();
      if (now - stagesAt < 2_000) return;
      stagesAt = now;
      stages = subAgentStagesSince(config.dbPath, idNumber(conversation.id), startedAt)
        .filter((agent) => agent.state !== "pending")
        .slice(-5)
        .map((agent) => stageLine(agent, now));
    };
    const body = (): string => {
      if (last !== undefined) return renderLive(last, trail, stages);
      return "🤔 思考中…";
    };
    // How far the turn got, in the header badge: "第 3 步 · 2m18s" beats a bare clock.
    const workingTag = (): string => {
      const { done, running } = stepCount(trail);
      if (running) return `第 ${done + 1} 步 · ${age()}`;
      if (done === 0) return age();
      return `${done} 步 · ${age()}`;
    };
    const visibleStatus = (): string =>
      status !== ""
        ? status
        : stalledAfterMs !== undefined
          ? `⏳ ${age()} · 超过 ${Math.round(stalledAfterMs / 60_000)} 分钟，点「停止」中断`
          : "";
    const liveHeader = (): CardHeader => {
      const shown = visibleStatus();
      return {
        ...WORKING_HEADER,
        title: `${CARD_BRAND} · 处理中`,
        ...(subtitle !== undefined && subtitle.length > 0 ? { subtitle } : {}),
        tags: [{ text: shown === "" ? workingTag() : shown.replace(/^[⏸️⏳]+\s*/u, ""), color: shown === "" ? "blue" : "orange" }],
      };
    };
    // Stopping used to mean finding the input box and typing /stop, on a phone, while the run kept
    // going. The card is where the progress lives, so the way to stop lives there too.
    const stopButtons = (): CardButton[] => [
      { label: "停止", value: { kind: "stop", conversationId: idNumber(conversation.id) }, type: "danger" },
    ];
    // Feishu redraws the whole card on every patch and a token is not a frame: a fast model used to
    // re-upload the card several times a second, which is where the `2200` stream errors came from.
    // One frame per 300ms looks the same to a reader, and the frame that is queued is always the
    // newest one — the last thing said still ends up on the card.
    const PAINT_MIN_MS = 300;
    let paintedAt = 0;
    // Raised by a rejected patch (230020): the next paint waits out the window instead of feeding
    // the rate limiter that is already refusing us.
    let quietUntil = 0;
    let lastFrame = "";
    let pendingFrame: ReturnType<typeof setTimeout> | undefined;
    const flushFrame = (): void => {
      pendingFrame = undefined;
      if (phase !== "live") return;
      refreshStages();
      const text = body();
      const shown = visibleStatus();
      const badge = shown === "" ? workingTag() : shown;
      const frame = `${text}\u0000${badge}`;
      // Nothing new: the 20s tick and a commit that changed no visible word do not need a round trip.
      if (frame === lastFrame) return;
      lastFrame = frame;
      paintedAt = Date.now();
      const liveExtras = prompt.trim().length > 0 ? { prompt } : undefined;
      void patchCard(cardId, text, shown, stopButtons(), liveHeader(), undefined, false, liveExtras).then(
        () => {
          if (streamErrorSuppressed === 0) return;
          log("feishu", "stream patch recovered", {
            failures: streamErrors,
            suppressed: streamErrorSuppressed,
            quietSeconds: Math.round(quietTotal / 1000),
          });
          streamErrorSuppressed = 0;
          quietTotal = 0;
        },
        (error: unknown) => {
          const backoff = patchBackoffMs(error);
          if (backoff > 0) {
            quietUntil = Date.now() + backoff;
            quietTotal += backoff;
          }
          streamErrors += 1;
          if (streamErrors <= 3) logError("feishu", "stream patch failed", error);
          else streamErrorSuppressed += 1;
        },
      );
    };
    const paint = (): void => {
      if (phase !== "live") return;
      const wait = Math.max(PAINT_MIN_MS - (Date.now() - paintedAt), quietUntil - Date.now());
      if (wait <= 0) {
        flushFrame();
        return;
      }
      if (pendingFrame === undefined) {
        pendingFrame = setTimeout(flushFrame, wait);
        pendingFrame.unref?.();
      }
    };

    const controls = {
      setStatus(text: string): void {
        status = text;
        paint();
      },
      clearStatus(): void {
        status = "";
        stalledAfterMs = undefined;
        paint();
      },
    };
    const conversationIdNum = idNumber(conversation.id);

    return {
      /** Open the tap: steps land as they happen, and the clock ticks even when nothing does. */
      async start(): Promise<void> {
        activeLiveCards.set(conversationIdNum, { cardId, at: Date.now(), ...controls });
        watcher = await watchLive(conversation, (live) => {
          if (phase !== "live") return;
          last = live;
          trail = advance(trail, live, Date.now(), hintFor(live));
          for (const tool of live.tools) tools.add(tool);
          paint();
        });
        // A silent model or a long tool round writes no commits, so tick the card ourselves; the
        // body is re-rendered from the last snapshot because the running step's clock lives there.
        timer = setInterval(paint, 20_000);
      },
      /** Say something instead of the working line — queued, stalled — until it is cleared. */
      setStatus: controls.setStatus,
      clearStatus: controls.clearStatus,
      /** Warn once if the run looks stuck, without cutting it. */
      stall(afterMs: number): void {
        watchdog = setTimeout(() => {
          stalledAfterMs = afterMs;
          paint();
        }, afterMs);
      },
      tools,
      /** The run settled: freeze the card so nothing rewrites it under the answer. */
      async finish(): Promise<void> {
        if (finished) return;
        finished = true;
        phase = "delivering";
        if (activeLiveCards.get(conversationIdNum)?.cardId === cardId) activeLiveCards.delete(conversationIdNum);
        if (timer !== undefined) clearInterval(timer);
        if (watchdog !== undefined) clearTimeout(watchdog);
        if (pendingFrame !== undefined) clearTimeout(pendingFrame);
        await watcher?.stop();
      },
    };
  }

  return { sendText, sendTextDirect, sendMarkdown, replyOrSend, patchCardContent, patchCard, pingDone, deliverAnswer, replyCard, replyText, markWorking, settleMark, downloadResource, downloadImage, noticeIsRich, sendNotice, noticeMode, sendNoticeNow, turnContextLabel, turnModelInfo, runRoutineTurn, withUuid, sendHeld, liveCard };
}

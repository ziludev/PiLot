import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { config } from "../config.ts";
import { markTree, touchedSince } from "../git/changes.ts";
import { retryTransient } from "./gw.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import type { FeishuIm } from "./gw.ts";
import { watchLive, type LiveSnapshot } from "../core/live.ts";
import { advance, stepCount, type Trail } from "../runtime/steps.ts";
import { composeAnswer, type AnswerBlock } from "../core/answer.ts";
import { conversationForSurface } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { rememberCardText } from "../core/card-text.ts";
import { recordVerdict } from "../core/verdicts.ts";
import { hold as holdForRetry, sendKey, type OutboxEntry } from "../core/outbox.ts";
import { LedgerDoc } from "../extensions/ledger.ts";
import { type CardPhase } from "../core/cards.ts";
import { type TurnDetails } from "../core/details.ts";
import { takeDecisions } from "../core/decisions.ts";
import { callHints } from "../core/activity.ts";
import { doneVerdict, takeDone } from "../extensions/done.ts";
import { turnEnded, turnStarted } from "../extensions/turn-lifecycle.ts";
import { proactiveOf, type ProactiveMode } from "../core/access.ts";
import { sniff } from "./metadata.ts";
import { card, inQuietHours, shouldPingDone, noticeHeader, LIVE_BODY_ELEMENT_ID, streamingCard } from "./card-builder.ts";
import { type CardButton, type CardHeaderTag, type CardHeader, type CardExtras } from "./card-types.ts";
import { shortModelLabel, stripInlineCode, splitAnswerForCards } from "./card-markdown.ts";
import { WORKING_HEADER, verdictHeader, REACTION_WORKING, REACTION_DONE, stopReason } from "./card-status.ts";
import { touchedLine, larkClient } from "./parsing.ts";
import { enqueueTurn } from "./turn-queue.ts";
import { collectStageProgress, isWithdrawnError, patchBackoffMs, serializePatch, renderLive, patchRetryDelay } from "./live-card.ts";
import { idNumber } from "../ids.ts";
import { attachFullViewMeta } from "../extensions/views.ts";
import { createNoticeSupport } from "./delivery-notice.ts";
import { createLiveCard } from "./delivery-live.ts";
import type { FeishuBridgeState } from "./state.ts";

export interface FeishuDeliveryDeps {
  bridgeState: FeishuBridgeState;
  im: FeishuIm;
  runtime: AgentRuntime;
  threadForChat: (chatId: string) => Promise<boolean>;
}

export type FeishuDelivery = ReturnType<typeof createFeishuDelivery>;

export function createFeishuDelivery({ bridgeState, im, runtime, threadForChat }: FeishuDeliveryDeps) {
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

  function shouldDisableCardkit(error: unknown): boolean {
    const code = (error as { code?: unknown } | undefined)?.code;
    const status = (error as { status?: unknown } | undefined)?.status;
    if (status === 404 || code === 99991672 || code === 200621 || code === 300309) return true;
    const msg = error instanceof Error ? error.message : String(error ?? "");
    return /\b(99991672|200621|300309|no permission|not found)\b/i.test(msg);
  }

  /**
   * Streams updated markdown into a CardKit 2.0 card's `live_body` element.
   * Returns `true` when streamed via CardKit, `false` when caller should fall back to `patchCard`.
   */
  async function streamLiveBody(messageId: string, markdown: string): Promise<boolean> {
    if (im.cardkit === undefined || !bridgeState.cardkitAvailable()) return false;
    const next = bridgeState.nextStreamingSequence(messageId);
    if (next === undefined) return false;
    try {
      await serializePatch(messageId, () =>
        im.cardkit!.streamContent(next.cardId, LIVE_BODY_ELEMENT_ID, markdown, next.sequence),
      );
      return true;
    } catch (error: unknown) {
      if (shouldDisableCardkit(error)) {
        bridgeState.markCardkitUnavailable();
        bridgeState.clearStreamingCard(messageId);
        log("feishu", "cardkit unavailable, falling back to im/v1 patch", { error: error instanceof Error ? error.message : String(error) });
      } else {
        logError("feishu", "cardkit stream failed, falling back to patch", error);
      }
      return false;
    }
  }

  /** Patch a card to content the caller built itself (a settled approval card keeps its request
   *  body; rebuilding it from markdown would lose the tool block and the frozen buttons). */
  async function patchCardContent(messageId: string, content: string, text: string, settleStreaming = true): Promise<void> {
    if (text.length > 0) void rememberCardText(runtime.harness, context, messageId, text);
    const streamEntry = im.cardkit !== undefined && bridgeState.cardkitAvailable()
      ? bridgeState.nextStreamingSequence(messageId)
      : undefined;
    if (streamEntry !== undefined) {
      try {
        await serializePatch(messageId, () =>
          im.cardkit!.update(streamEntry.cardId, content, streamEntry.sequence),
        );
        if (settleStreaming) bridgeState.clearStreamingCard(messageId);
        return;
      } catch (error: unknown) {
        if (shouldDisableCardkit(error)) bridgeState.markCardkitUnavailable();
        bridgeState.clearStreamingCard(messageId);
        logError("feishu", "cardkit update failed, falling back to im/v1 patch", error);
      }
    }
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
    await patchCardContent(messageId, content, keepText ? markdown : "", keepText);
  }

  const { downloadResource, downloadImage, noticeIsRich, sendNotice, noticeMode, sendNoticeNow, turnContextLabel, turnModelInfo, withUuid } = createNoticeSupport({ im, runtime, sendText });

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
    options: {
      thread?: boolean;
      mention?: string;
      buttons?: CardButton[];
      header?: CardHeader;
      extras?: CardExtras;
      streaming?: boolean;
    } = {},
  ): Promise<string | undefined> {
    const body = options.mention === undefined ? markdown : `<at id=${options.mention}></at> ${markdown}`;
    if (options.streaming === true && im.cardkit !== undefined && bridgeState.cardkitAvailable()) {
      try {
        const cardJson = JSON.stringify(
          streamingCard(body, {
            header: options.header,
            prompt: options.extras?.prompt,
            buttons: options.buttons,
          }),
        );
        const cardKitId = await im.cardkit.create(cardJson);
        const response = await retryTransient<{ data?: { message_id?: string } }>(() =>
          im.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: "interactive",
              content: JSON.stringify({ type: "card", data: { card_id: cardKitId } }),
              ...(options.thread === true ? { reply_in_thread: true } : {}),
            },
          }),
        );
        const sentId = response?.data?.message_id;
        if (typeof sentId === "string" && sentId.length > 0) {
          bridgeState.setStreamingCard(sentId, cardKitId, 1);
          return sentId;
        }
      } catch (error: unknown) {
        if (shouldDisableCardkit(error)) bridgeState.markCardkitUnavailable();
        log("feishu", "cardkit reply failed, falling back to interactive card json", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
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
        title: "定时任务",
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
      const turnLock = await slot.acquire();
      if (turnLock.status === "cancelled") {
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
          .catch((error: unknown) => {
            logError("feishu", "could not read routine answer blocks", error);
            return [] as AnswerBlock[];
          });
        const text = blocks.length > 0 ? composeAnswer(blocks) : answer || "（模型没有返回文本）";
        const touched = treeMark === undefined ? [] : await touchedSince(workDir, treeMark).catch((error: unknown) => {
          logError("feishu", "could not read touched files after routine", error);
          return [];
        });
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
          failedClaim ? { callout: "orange-50" } : undefined,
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
    return createLiveCard(runtime, bridgeState, patchCard, conversation, cardId, prompt, startedAt, subtitle, streamLiveBody);
  }

  return { sendText, sendTextDirect, sendMarkdown, replyOrSend, patchCardContent, patchCard, streamLiveBody, pingDone, deliverAnswer, replyCard, replyText, markWorking, settleMark, downloadResource, downloadImage, noticeIsRich, sendNotice, noticeMode, sendNoticeNow, turnContextLabel, turnModelInfo, runRoutineTurn, withUuid, sendHeld, liveCard };
}


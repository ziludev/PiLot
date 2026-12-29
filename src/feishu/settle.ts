import { composeAnswer, type AnswerBlock } from "../core/answer.ts";
import { attachSubmission, claimForDelivery, markCardDelivered } from "../core/cards.ts";
import { type markTree, touchedSince } from "../git/changes.ts";
import { rememberClarifyCard, type takeClarify } from "../extensions/clarify.ts";
import { CLARIFY_INPUT, clarifyButtons } from "./clarify-card.ts";
import { config } from "../config.ts";
import { lastRequestMessages, lastRequestTokens } from "../extensions/context-guard.ts";
import type { takeDecisions } from "../core/decisions.ts";
import { saveTurnDetails, type TurnDetails } from "../core/details.ts";
import { doneVerdict, type takeDone } from "../extensions/done.ts";
import { continueButton, shouldPingDone } from "./card-builder.ts";
import { type CardExtras, type CardHeaderTag } from "./card-types.ts";
import { stopReason, verdictHeader } from "./card-status.ts";
import type { FeishuDelivery } from "./delivery.ts";
import { touchedLine, type IncomingMessage, type ParsedContent } from "./parsing.ts";
import type { BurstItem, TurnSlot } from "./turn-queue.ts";
import { log, logError } from "../log.ts";
import { failureLineOf } from "../runtime/outage.ts";
import { forget as forgetWait } from "../extensions/retry-notice.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import { idNumber } from "../ids.ts";
import { LedgerDoc } from "../extensions/ledger.ts";
import { collectStageProgress } from "./live-card.ts";

/**
 * Compact after the answer when the next request would carry more than this.
 *
 * Message count alone is a bad proxy: a chat with short messages reaches ~18 tokens each (1600
 * messages in 30k tokens), a chat full of tool output and quoted cards reaches ~235. The same 400
 * means 7k tokens in one and 94k in the other, so both limits stand — whichever trips first.
 */
const COMPACT_ABOVE_TOKENS = 30_000;

/** ...and the message count, for the chat whose messages are cheap. Long context is slow per step. */
const COMPACT_AFTER_MESSAGES = 400;

export type FeishuMessage = NonNullable<IncomingMessage["message"]> & { message_id: string; chat_id: string };
export type Conversation = Awaited<ReturnType<AgentRuntime["conversationFor"]>>;
export type LiveCardHandle = ReturnType<FeishuDelivery["liveCard"]>;
export type BudgetSnapshot = Awaited<ReturnType<AgentRuntime["budget"]>>;

export type AuthorizedInbound = {
  event: IncomingMessage;
  message: FeishuMessage;
  replyTargetId: string;
  say: (text: string) => Promise<void>;
  parsed: ParsedContent;
  text: string;
  owner: string[];
  senderId: string;
  isOwner: boolean;
  isGroupChat: boolean;
  ownerName: string;
};

export type PreparedTurn = {
  inbound: AuthorizedInbound;
  chatId: string;
  startedAt: number;
  conversation: Conversation;
  convId: number;
  budget: BudgetSnapshot;
  burst: BurstItem[];
  replyOptions: { thread: boolean; mention: string | undefined };
  rawPrompt: string;
  contextLabel: string | undefined;
  cardId: string;
  requestId: string;
  card: LiveCardHandle;
  slot: TurnSlot;
};

export type TurnExecution = {
  settled: Awaited<ReturnType<Awaited<ReturnType<Conversation["submit"]>>["wait"]>>;
  answerEntry: Awaited<ReturnType<Awaited<ReturnType<Conversation["submit"]>>["wait"]>>["entry"];
  autoContinued: boolean;
  decisions: ReturnType<typeof takeDecisions>;
  claim: ReturnType<typeof takeDone>;
  clarify: ReturnType<typeof takeClarify>;
  turnSeconds: number;
  turnAgent: Awaited<ReturnType<Conversation["agent"]>> | undefined;
  workDir: string;
  treeMark: Awaited<ReturnType<typeof markTree>> | undefined;
  claimed: boolean;
  ownsPending: boolean;
};

export type FeishuSettlerRuntime = Pick<
  AgentRuntime,
  "harness" | "answerText" | "answerBlocks" | "budget" | "turnPage" | "turnSteps" | "recordMessage"
>;

export interface FeishuSettlerDeps {
  runtime: FeishuSettlerRuntime;
  delivery: FeishuDelivery;
}

export type SubmissionRunResult = {
  settled: Awaited<ReturnType<Awaited<ReturnType<Conversation["submit"]>>["wait"]>>;
  answerEntry: Awaited<ReturnType<Awaited<ReturnType<Conversation["submit"]>>["wait"]>>["entry"];
  autoContinued: boolean;
  claimed: boolean;
  ownsPending: boolean;
  claimFound?: Awaited<ReturnType<typeof claimForDelivery>>["found"];
};

/**
 * Shared submit -> attachSubmission -> wait -> single turn_limit auto-continue -> claimForDelivery
 * pipeline used by both inbound turns and card-button continuations.
 */
export async function runSubmissionWithAutoContinue(params: {
  harness: AgentRuntime["harness"];
  conversation: Conversation;
  submitPayload: Parameters<Conversation["submit"]>[0];
  requestId: string;
  continueRequestId: string;
  bootId: string;
  logLabel: string;
  beforeWait?: () => Promise<void>;
  onSettled?: (settled: SubmissionRunResult["settled"]) => void;
}): Promise<SubmissionRunResult> {
  const {
    harness,
    conversation,
    submitPayload,
    requestId,
    continueRequestId,
    bootId,
    logLabel,
    beforeWait,
    onSettled,
  } = params;
  const submission = await conversation.submit(submitPayload, context);
  await attachSubmission(harness, context, requestId, idNumber(submission.id)).catch((error: unknown) =>
    logError("feishu", `could not attach ${logLabel} submission`, error),
  );
  if (beforeWait !== undefined) await beforeWait();
  let settled = await submission.wait(context);
  const firstEntry = settled.entry;
  onSettled?.(settled);
  let autoContinued = false;
  if (settled.reason === "turn_limit") {
    log("feishu", "turn limit reached, continuing once", { requestId, logLabel });
    const continued = await conversation
      .submit({ type: "continue", requestId: continueRequestId }, context)
      .catch((error: unknown) => {
        logError("feishu", `could not continue ${logLabel} after turn limit`, error);
        return undefined;
      });
    if (continued !== undefined) {
      await attachSubmission(harness, context, requestId, idNumber(continued.id)).catch((error: unknown) =>
        logError("feishu", `could not attach continued ${logLabel} submission`, error),
      );
      const rest = await continued.wait(context).catch((error: unknown) => {
        logError("feishu", `continued ${logLabel} wait failed`, error);
        return undefined;
      });
      if (rest !== undefined) {
        settled = rest;
        autoContinued = true;
      }
    }
  }
  const answerEntry = autoContinued ? firstEntry : settled.entry;
  const claimed = await claimForDelivery(harness, context, requestId, bootId).catch((error: unknown) => {
    logError("feishu", `could not claim ${logLabel} card for delivery`, error);
    return undefined;
  });
  if (claimed !== undefined && !claimed.claimed) {
    return { settled, answerEntry, autoContinued, claimed: false, ownsPending: false, claimFound: claimed.found };
  }
  if (claimed === undefined) {
    return { settled, answerEntry, autoContinued, claimed: false, ownsPending: true };
  }
  return { settled, answerEntry, autoContinued, claimed: true, ownsPending: true };
}

/**
 * Stage 4 of the inbound turn pipeline: freeze live output, index messages for reply-forking,
 * deliver the final card (done / turn_limit / aborted / error), ping the user, and run page-turn
 * or compaction when the conversation grows too long.
 */
export function createFeishuSettler(deps: FeishuSettlerDeps) {
  const { runtime, delivery } = deps;
  const { pingDone, deliverAnswer, sendNotice, turnContextLabel, turnModelInfo } = delivery;

  async function settleTurn(prepared: PreparedTurn, execution: TurnExecution): Promise<boolean> {
    const { inbound, chatId, conversation, convId, budget, replyOptions, rawPrompt, burst, startedAt, contextLabel, cardId, card } = prepared;
    const { message, replyTargetId } = inbound;
    const { settled, answerEntry, autoContinued, decisions, claim, clarify, turnSeconds, turnAgent, workDir, treeMark } = execution;

    // The answer is on the wire: record it before ping / page-turn / compaction. Without this a
    // restart in between leaves the record at `delivering` and the next boot posts the same
    // finished answer again as 「已完成（重启后补发）」 (12-25 10:43 / 14:54).
    const markDelivered = (answered: boolean): Promise<void> =>
      markCardDelivered(runtime.harness, context, prepared.requestId, answered).catch((error: unknown) =>
        logError("feishu", "could not mark card delivered", error),
      );

    // Freeze live output first, then write the answer.
    await card.finish();
    // The ping is the only notification Feishu gives: a card patch is silent, and "✅ 答完了 ·
    // 62s" tells a locked phone that something finished. It used to carry the head of the answer
    // too, which in a group read as the same answer twice — and the head is the first line, so
    // "我这边的情况如下：" was all it ever said. A group's root message is a broadcast, not
    // somebody waiting, so it stays silent; a topic thread pings even inside a group.
    const pings =
      shouldPingDone(config.feishu.donePingSeconds, turnSeconds * 1000) &&
      (replyOptions.thread === true || message.chat_type !== "group");
    const ping = async (text: string): Promise<void> => {
      if (!pings) return;
      await pingDone(chatId, replyTargetId, text, { thread: replyOptions.thread === true });
    };
    const modelInfo = await turnModelInfo(turnAgent);
    const subtitle = (await turnContextLabel(convId, chatId, workDir).catch((error: unknown) => { logError("feishu", "could not compute settle subtitle", error); return undefined; })) ?? contextLabel;
    const customModelTags: CardHeaderTag[] | undefined =
      modelInfo.customTag === undefined ? undefined : [{ text: modelInfo.customTag, color: "indigo" }];
    const promptExtra: Partial<CardExtras> = burst.length > 1 && rawPrompt.length > 0 ? { prompt: rawPrompt } : {};
    // One builder for all four exits. The failure paths used to hand over a card with a reason
    // and nothing to look at, exactly when "which step broke, and what did it print" is the
    // question the owner is about to ask.
    const turnPanel = async (spentUsd: number): Promise<Omit<TurnDetails, "at"> | undefined> => {
      if (answerEntry === undefined) return undefined;
      const taken = await runtime
        .turnSteps(conversation, idNumber(answerEntry), settled.answer as unknown as number)
        .catch((error: unknown) => {
          logError("feishu", "could not read turn steps on settle", error);
          return [];
        });
      const stages = await collectStageProgress(config.dbPath, convId, startedAt, Date.now(), () =>
        runtime.harness.snapshot(LedgerDoc, context),
      ).then((progress) => progress.lines).catch((error: unknown) => {
        logError("feishu", "could not collect stage progress on settle", error);
        return [];
      });
      if (taken.length === 0 && decisions.length === 0 && stages.length === 0) return undefined;
      return {
        steps: taken,
        seconds: turnSeconds,
        costUsd: spentUsd,
        decisions,
        ...(stages.length > 0 ? { stages } : {}),
        ...(burst.length > 1 && rawPrompt.length > 0 ? { prompt: rawPrompt } : {}),
        model: modelInfo.label,
      };
    };
    if (answerEntry !== undefined) {
      // Remember where this message landed so a later reply can fork at it. The card is
      // indexed too: people reply to the answer, not to their own question, and a thread
      // rooted at the answer is what has to become its own conversation.
      const entryId = idNumber(answerEntry);
      await runtime
        .recordMessage(message.message_id, conversation, entryId)
        .catch((error) => logError("feishu", "could not index message", error));
      await runtime
        .recordMessage(cardId, conversation, entryId)
        .catch((error) => logError("feishu", "could not index answer card", error));
    }

    if (settled.status === "done" && settled.answer !== undefined) {
      const answer = await runtime.answerText(conversation, settled.answer, answerEntry);
      log("feishu", "answer read", { chars: answer.length });
      const after = await runtime.budget(chatId).catch((error: unknown) => { logError("feishu", "could not read budget after turn", error); return undefined; });
      const cost = after === undefined ? 0 : Math.max(0, after.spentToday - budget.spentToday);
      const touched = treeMark === undefined ? [] : await touchedSince(workDir, treeMark).catch((error: unknown) => {
        logError("feishu", "could not read touched files on settle", error);
        return [];
      });
      // One line under the card, and only when it has something to say: what changed on disk.
      // "12 个工具" and "$0.31" were readable but not actionable, and the ping under the card
      // already says how long the turn took.
      const meta = touchedLine(touched);
      // The steps are always recorded (the client reads them) and now ride along in the answer
      // card as a folded panel, so a group sees the work too and nothing has to be pressed.
      const steps = await turnPanel(cost);
      if (steps !== undefined) {
        await saveTurnDetails(runtime.harness, context, message.message_id, steps).catch((error) =>
          logError("feishu", "could not save turn details", error),
        );
      }
      const blocks = await runtime
        .answerBlocks(conversation, settled.answer, answerEntry)
        .catch((error: unknown) => {
          logError("feishu", "could not read answer blocks on settle", error);
          return [] as AnswerBlock[];
        });
      const text = blocks.length > 0 ? composeAnswer(blocks) : answer || "（模型没有返回文本）";
      const replyCtx = { replyTo: replyTargetId, thread: replyOptions.thread === true };
      // A clarification is the card's question, so it gets its own blue header and the option buttons.
      const clarifying = clarify !== undefined && claim === undefined;
      if (clarifying && clarify !== undefined) {
        rememberClarifyCard(cardId, {
          chatId,
          question: clarify.question,
          options: clarify.options,
          messageId: replyTargetId,
          ...(message.thread_id === undefined ? {} : { threadId: message.thread_id }),
          ...(message.chat_type === undefined ? {} : { chatType: message.chat_type }),
          thread: replyOptions.thread === true,
        });
      }
      const baseHeader = clarifying
        ? { template: "blue" as const, title: "需要确认" }
        : claim === undefined
          ? { template: "green" as const, title: autoContinued ? "✅ 已完成（续跑一次）" : "✅ 已完成" }
          : doneVerdict(claim);
      const failedClaim = claim?.met === false;
      await deliverAnswer(
        chatId,
        cardId,
        text,
        meta,
        clarifying && clarify !== undefined
          ? clarifyButtons(chatId, clarify.options, {
              ...replyCtx,
              threadId: message.thread_id,
              chatType: message.chat_type,
              question: clarify.question,
            })
          : undefined,
        verdictHeader(baseHeader, {
          subtitle,
          elapsedMs: turnSeconds * 1000,
          icon: clarifying
            ? { token: "info_outlined", color: "blue" }
            : { token: failedClaim ? "warning_outlined" : "yes_outlined", color: failedClaim ? "orange" : "green" },
          extraTags: customModelTags,
        }),
        steps,
        replyCtx,
        {
          ...(clarifying ? { callout: "blue-50", freeInput: CLARIFY_INPUT } : failedClaim ? { callout: "orange-50" } : {}),
          ...promptExtra,
        },
      );
      await markDelivered(true);
      await ping(autoContinued ? `✅ 答完了（自动续跑一次） · ${turnSeconds}s` : `✅ 答完了 · ${turnSeconds}s`);
      // A conversation this long makes every step cost about a minute, and the tokens still fit the
      // window, so threshold compaction never fires. Compact on message count instead, after the
      // answer is out, so the user is not left waiting for the next turn to be slow.
      // A turn that asked for a page turn gets one now, while the answer is already out: the next
      // message lands on the new page, whose context is the note and nothing else. That page has
      // nothing to compact, so the count check below only runs when no page turned.
      const turned = await runtime.turnPage(convId).catch((error: unknown) => {
        logError("handoff", "could not turn the page", error);
        return undefined;
      });
      if (turned !== undefined) {
        await sendNotice(chatId, `📄 翻页了：接着在会话 #${String(turned)} 上做，交接笔记已带过去。`).catch(
          (error: unknown) => logError("handoff", "could not announce the page turn", error),
        );
      } else {
        const carried = lastRequestMessages(convId);
        const carriedTokens = lastRequestTokens(convId);
        if (carriedTokens > COMPACT_ABOVE_TOKENS || carried > COMPACT_AFTER_MESSAGES) {
          log("feishu", "conversation too long, compacting", { chatId, messages: carried, tokens: carriedTokens });
          await conversation.compact(undefined, context).catch((error: unknown) =>
            logError("feishu", "could not compact a long conversation", error),
          );
        }
      }
      return true;
    }

    if (settled.reason === "turn_limit") {
      const spent = await runtime.budget(chatId).catch((error: unknown) => { logError("feishu", "could not read budget after turn_limit", error); return undefined; });
      await deliverAnswer(
        chatId,
        cardId,
        `续跑一次仍没收尾（活比较大，不是出错）。\n\n进度都在，点「继续」接着做。`,
        "",
        continueButton(message.message_id),
        verdictHeader({ template: "orange", title: `到了 ${config.maxTurns} 步上限` }, {
          subtitle,
          elapsedMs: turnSeconds * 1000,
          icon: { token: "warning_outlined", color: "orange" },
          extraTags: customModelTags,
        }),
        await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
        undefined,
        { callout: "orange-50", ...promptExtra },
      );
      await markDelivered(false);
      await ping(`⏸️ 这轮到了 ${config.maxTurns} 步上限，续跑后仍未收尾 · ${turnSeconds}s`);
      return false;
    }

    if (settled.reason === "aborted") {
      // A turn the owner stopped is not a turn that broke. Same grey card — the work did not
      // finish — but it should read as the stop working, not as a fault.
      const spent = await runtime.budget(chatId).catch((error: unknown) => { logError("feishu", "could not read budget after abort", error); return undefined; });
      await deliverAnswer(
        chatId,
        cardId,
        "已经停在这里了。进度都在，点「继续」接着做。",
        "",
        continueButton(message.message_id),
        verdictHeader({ template: "grey", title: "已中断" }, {
          subtitle,
          elapsedMs: turnSeconds * 1000,
          icon: { token: "time_outlined", color: "neutral" },
          tagColor: "neutral",
          extraTags: customModelTags,
        }),
        await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
        undefined,
        { callout: "grey-50", ...promptExtra },
      );
      await markDelivered(false);
      await ping(`⏹️ 已中断 · ${turnSeconds}s`);
      return false;
    }

    // The header says only that the run did not finish; the body says where it stopped, in
    // words. The enum used to sit in the title (`⚠️ 这次没答出来 · turn_limit`), which read as
    // a stack trace on a phone.
    const reason = settled.reason ?? "unanswered";
    // `unanswered` covers a quota that ran out, a provider at capacity and a dropped connection;
    // only one of them is worth clicking 「继续」 for. The provider's own error is still in the last
    // assistant entry, so say which of the five it was instead of the one word.
    if (reason === "unanswered") forgetWait(convId);
    const why =
      reason === "unanswered"
        ? await failureLineOf(runtime.harness, convId, context).catch((error: unknown) => { logError("feishu", "could not read failure line", error); return undefined; })
        : undefined;
    const detailText = settled.detail === undefined ? "" : `${String(settled.detail)}\n\n`;
    const spent = await runtime.budget(chatId).catch((error: unknown) => { logError("feishu", "could not read budget after failure", error); return undefined; });
    await deliverAnswer(
      chatId,
      cardId,
      `${detailText}${why ?? `卡在：${stopReason(reason)}。进度都在，点「继续」接着做。`}`,
      "",
      continueButton(message.message_id),
      verdictHeader({ template: "grey", title: "这轮没跑完" }, {
        subtitle,
        elapsedMs: turnSeconds * 1000,
        icon: { token: "warning_outlined", color: "neutral" },
        tagColor: "neutral",
        extraTags: customModelTags,
      }),
      await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
      undefined,
      { callout: "grey-50", ...promptExtra },
    );
    await markDelivered(false);
    await ping(`⚠️ 这轮没跑完（${stopReason(reason)}）· ${turnSeconds}s`);
    return false;
  }

  return { settleTurn };
}

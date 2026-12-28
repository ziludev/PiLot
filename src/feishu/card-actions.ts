import { config } from "../config.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import { composeAnswer, type AnswerBlock } from "../core/answer.ts";
import { log, logError } from "../log.ts";
import { record } from "../core/audit.ts";
import { attachSubmission, claimForDelivery, clearCardPending, markCardPending } from "../core/cards.ts";
import { lookupMessage } from "../core/threads.ts";
import { readTurnDetails } from "../core/details.ts";
import { turnEnded, turnStarted } from "../extensions/turn-lifecycle.ts";
import { chatAccess, chatTopicOf, levelOf, setChatLevel, setChatTurn, setIsolatedPolicy, type ChatLevel } from "../core/access.ts";
import { getApproval, pendingCount, resolveApproval } from "../core/approvals.ts";
import { sessionGrantKeys } from "../core/grants.ts";
import { addChatNote } from "../extensions/memory.ts";
import { continueButton, formMemo, card, shouldPingDone, renderDetails } from "./card-builder.ts";
import { verdictHeader } from "./card-status.ts";
import { type CardAction, settledModelCard, getBotOpenId, isOwnerOperator } from "./parsing.ts";
import { enqueueTurn } from "./turn-queue.ts";
import { forgetPendingClarify, takeClarifyCard } from "../extensions/clarify.ts";
import { CLARIFY_INPUT, settledClarifyCard } from "./clarify-card.ts";
import type { FeishuBridgeState } from "./state.ts";
import type { FeishuDelivery } from "./delivery.ts";
import type { FeishuChatMeta } from "./inbound.ts";
import type { PendingAsks } from "../core/pending-ask.ts";
import type { IncomingMessage } from "./parsing.ts";
import type { AgentRuntime as Runtime } from "../runtime-types.ts";
import type { FeishuIm } from "./gw.ts";
import { idNumber, toConversationId } from "../ids.ts";

export type FeishuCardActionsRuntime = Pick<
  Runtime,
  | "harness"
  | "answerBlocks"
  | "answerText"
  | "conversationFor"
  | "threads"
  | "setModel"
  | "defaultModel"
  | "grantSession"
>;

export interface FeishuCardActionsDeps {
  BOOT_ID: string;
  bridgeState: FeishuBridgeState;
  delivery: Pick<FeishuDelivery, "deliverAnswer" | "liveCard" | "patchCard" | "pingDone" | "turnContextLabel">;
  chatMeta?: Pick<FeishuChatMeta, "threadForChat">;
  groupInstructions: (topic?: string, viewer?: "owner" | "member") => string;
  handle: (event: IncomingMessage, options?: { replay?: boolean }) => Promise<void>;
  im: FeishuIm;
  pendingAsks: PendingAsks<IncomingMessage>;
  runtime: FeishuCardActionsRuntime;
  stopConversation: (
    runtime: Pick<Runtime, "harness">,
    conversationId: number,
    options?: { all?: boolean },
  ) => Promise<{ cancelled: number; aborted: boolean }>;
}

export type FeishuCardActions = ReturnType<typeof createFeishuCardActions>;

export function createFeishuCardActions({
  BOOT_ID,
  bridgeState,
  delivery,
  chatMeta,
  groupInstructions,
  handle,
  im,
  pendingAsks,
  runtime,
  stopConversation,
}: FeishuCardActionsDeps) {
  const { deliverAnswer, liveCard, patchCard, pingDone, turnContextLabel } = delivery;
  const threadForChat = chatMeta?.threadForChat;
  async function renderAnswerBody(
    conversation: Awaited<ReturnType<AgentRuntime["conversationFor"]>>,
    answerId: Parameters<AgentRuntime["answerBlocks"]>[1],
    fromId?: Parameters<AgentRuntime["answerBlocks"]>[2],
  ): Promise<string> {
    const blocks = await runtime.answerBlocks(conversation, answerId, fromId).catch((error: unknown) => {
      logError("feishu", "could not read answer blocks", error);
      return [] as AnswerBlock[];
    });
    if (blocks.length > 0) return composeAnswer(blocks);
    return (await runtime.answerText(conversation, answerId, fromId)) || "（模型没有返回文本）";
  }

  async function continueFromCard(chatId: string, cardId: string, messageId: string): Promise<void> {
    await bridgeState.runOnce(cardId, () => runContinueFromCard(chatId, cardId, messageId));
  }

  async function runContinueFromCard(chatId: string, cardId: string, messageId: string): Promise<void> {
    const startedAt = Date.now();
    let card: ReturnType<typeof liveCard> | undefined;
    const requestId = `continue-card:${cardId}:${startedAt}`;
    let ownsPending = false;
    try {
      // The index knows which conversation answered this message; a topic's fork is not the chat's
      // own conversation, so a missing entry is the only case that falls back to the chat.
      const hit = await lookupMessage(runtime.harness, context, messageId).catch((error: unknown) => { logError("feishu", "could not lookup message on card continue", error); return undefined; });
      const indexed =
        hit === undefined ? undefined : await runtime.harness.conversation(toConversationId(hit.conversationId), context);
      const conversation = indexed ?? (await runtime.conversationFor(chatId));
      const threads = await runtime.threads().catch((error: unknown) => {
        logError("feishu", "could not read threads on card continue", error);
        return {} as Record<string, { key?: string }>;
      });
      const inThread =
        (threadForChat === undefined ? bridgeState.isTopicChat(chatId) : await threadForChat(chatId)) ||
        threads[String(conversation.id)] !== undefined;
      await markCardPending(runtime.harness, context, requestId, {
        cardId,
        chatId,
        conversationId: idNumber(conversation.id),
        messageId: messageId || cardId,
        thread: inThread,
      }).catch((error: unknown) => logError("feishu", "could not record pending continue card", error));
      ownsPending = true;
      const slot = enqueueTurn(idNumber(conversation.id));
      try {
      const turnLock = await slot.acquire();
      if (turnLock.status === "cancelled") {
        log("feishu", "queued card continue cancelled", { chatId, cardId });
        slot.done();
        await clearCardPending(runtime.harness, context, requestId).catch((error: unknown) => logError("feishu", "could not clear cancelled card continue", error));
        ownsPending = false;
        return;
      }
      const access = await chatAccess(runtime.harness, context).catch((error: unknown) => {
        logError("feishu", "could not read chat access on card action", error);
        return {} as Record<string, ChatLevel>;
      });
      if (levelOf(chatId, access, config.feishu.allowedChatIds) === "group") {
        // A card continue is owner-only, so restore the owner turn state before resuming; otherwise
        // a previous member turn would leave the conversation on member instructions.
        const topic = await chatTopicOf(runtime.harness, context, idNumber(conversation.id)).catch((error: unknown) => {
          logError("feishu", "could not read chat topic on card continue", error);
          return undefined;
        });
        await setIsolatedPolicy(runtime.harness, context, idNumber(conversation.id)).catch((error: unknown) => logError("feishu", "could not set isolated policy on card continue", error));
        await conversation
          .configure({ compaction: { reserveTokens: 8_192 } }, context)
          .catch((error: unknown) => logError("feishu", "could not set group compaction", error));
        await conversation
          .configure({ instructions: groupInstructions(topic, "owner") }, context)
          .catch((error: unknown) => logError("feishu", "could not set group instructions", error));
        await setChatTurn(runtime.harness, context, idNumber(conversation.id), "owner").catch(
          (error: unknown) => logError("feishu", "could not mark the continue turn", error),
        );
      }
      const turnAgent = await conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read agent on card continue", error); return undefined; });
      const workDir = turnAgent?.cwd ?? config.workspace;
      const subtitle = await turnContextLabel(idNumber(conversation.id), chatId, workDir).catch((error: unknown) => { logError("feishu", "could not compute card continue subtitle", error); return undefined; });
      // Same living card as a fresh turn: resuming an 80-step run behind a frozen "继续中…" hides the
      // seven minutes it takes, which is exactly when someone is watching for progress.
      card = liveCard(conversation, cardId, "", startedAt, subtitle);
      card.stall(300_000);
      await card.start();
      turnStarted(idNumber(conversation.id));
      const submission = await conversation.submit(
        { type: "continue", requestId },
        context,
      );
      await attachSubmission(runtime.harness, context, requestId, idNumber(submission.id)).catch(
        (error: unknown) => logError("feishu", "could not attach continue submission", error),
      );
      let settled = await submission.wait(context);
      const firstEntry = settled.entry;
      let autoContinued = false;
      if (settled.reason === "turn_limit") {
        const continued = await conversation
          .submit({ type: "continue", requestId: `${requestId}:continue` }, context)
          .catch((error: unknown) => {
            logError("feishu", "could not continue card after turn limit", error);
            return undefined;
          });
        if (continued !== undefined) {
          await attachSubmission(runtime.harness, context, requestId, idNumber(continued.id)).catch(
            (error: unknown) => logError("feishu", "could not attach continued card submission", error),
          );
          const rest = await continued.wait(context).catch((error: unknown) => { logError("feishu", "continued card wait failed", error); return undefined; });
          if (rest !== undefined) {
            settled = rest;
            autoContinued = true;
          }
        }
      }
      const answerEntry = autoContinued ? firstEntry : settled.entry;
      const claimed = await claimForDelivery(runtime.harness, context, requestId, BOOT_ID).catch((error: unknown) => {
        logError("feishu", "could not claim continue card", error);
        return undefined;
      });
      if (claimed !== undefined && !claimed.claimed) {
        ownsPending = false;
        log("feishu", "continue card already claimed", { requestId, found: claimed.found });
        return;
      }
      if (claimed === undefined) {
        log("feishu", "could not claim continue card", { requestId });
        return;
      }
      await card.finish();
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      log("feishu", "card continue settled", { status: settled.status, seconds });
      if (settled.status === "done" && settled.answer !== undefined) {
        const answer = await renderAnswerBody(conversation, settled.answer, answerEntry);
        await deliverAnswer(
          chatId,
          cardId,
          answer,
          "",
          undefined,
          verdictHeader({ template: "green", title: "接着答完了" }, {
            subtitle,
            elapsedMs: seconds * 1000,
            icon: { token: "yes_outlined", color: "green" },
          }),
          undefined,
          { replyTo: messageId || cardId, thread: inThread },
          undefined,
        );
        if (shouldPingDone(config.feishu.donePingSeconds, seconds * 1000)) {
          await pingDone(chatId, messageId || cardId, `✅ 接着答完了 · ${seconds}s`, { thread: inThread });
        }
      } else {
        await deliverAnswer(
          chatId,
          cardId,
          `⚠️ 接着跑也没收尾：${settled.reason ?? "unanswered"}`,
          "",
          continueButton(messageId),
          verdictHeader({ template: "orange", title: "还是没收尾" }, {
            subtitle,
            elapsedMs: seconds * 1000,
            icon: { token: "warning_outlined", color: "orange" },
          }),
          undefined,
          { replyTo: messageId || cardId, thread: inThread },
          { callout: "orange-50" },
        );
        if (shouldPingDone(config.feishu.donePingSeconds, seconds * 1000)) {
          await pingDone(chatId, messageId || cardId, `⏸️ 还是没收尾 · ${seconds}s`, { thread: inThread });
        }
      }
      } finally {
        slot.done();
        turnEnded(idNumber(conversation.id));
      }
    } catch (error) {
      logError("feishu", "card continue failed", error);
      await deliverAnswer(
        chatId,
        cardId,
        `❌ 继续失败：${(error as Error).message}`,
        "",
        continueButton(messageId),
        verdictHeader({ template: "red", title: "出错了" }, {
          icon: { token: "warning_outlined", color: "red" },
        }),
        undefined,
        undefined,
        { callout: "red-50" },
      );
    } finally {
      // An error still has to stop the clock: a live card keeps patching and would paint over
      // the failure answer a moment after it lands.
      try {
        await card?.finish();
      } catch (error) {
        logError("feishu", "card continue finish failed", error);
      }
      if (ownsPending) await clearCardPending(runtime.harness, context, requestId).catch((error: unknown) => logError("feishu", "could not clear card continue pending", error));
    }
  }

  async function handleCardAction(payload: CardAction): Promise<Record<string, unknown>> {
    const receivedAt = Date.now();
    const value = payload.action?.value ?? {};
    const actionName = payload.action?.name ?? "";
    // Inside a form the callback carries the form's fields as `value` and drops the button's own
    // value, so the pressed button is only readable from its name (`<kind>_<index>`, see card()).
    const kind = typeof value["kind"] === "string" ? (value["kind"] as string) : actionName.replace(/_\d+$/, "");

    const ownerName = config.feishu.ownerName;
    if (kind === "set-model") {
      const operator = payload.operator?.open_id ?? "";
      if (!isOwnerOperator(operator)) return { toast: { type: "warning", content: `只有 ${ownerName} 能换模型` } };
      const target = Number(value["conversationId"]);
      const provider = typeof value["provider"] === "string" ? value["provider"] : config.model.provider;
      const modelId = typeof value["modelId"] === "string" ? value["modelId"] : "";
      if (!Number.isFinite(target) || modelId.length === 0) return { toast: { type: "error", content: "缺少模型或会话" } };
      const conversation = await runtime.harness
        .conversation(toConversationId(target), context)
        .catch((error: unknown) => { logError("feishu", "could not load conversation for set-model", error); return undefined; });
      if (conversation === undefined) return { toast: { type: "error", content: "会话不在了" } };
      await runtime.setModel(conversation, { provider, modelId });
      log("feishu", "model switched from a card", { conversationId: target, provider, modelId });
      const messageId = payload.context?.open_message_id;
      if (messageId !== undefined) {
        // Settle the card without buttons so a completed pick cannot be clicked again.
        const [agent, defaultModel] = await Promise.all([
          conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read agent after set-model", error); return undefined; }),
          runtime.defaultModel().catch((error: unknown) => { logError("feishu", "could not read default model after set-model", error); return undefined; }),
        ]);
        const settled = settledModelCard({
          provider,
          modelId,
          thinking: agent?.thinkingLevel ?? config.thinkingLevel,
          defaultModelId: defaultModel?.modelId,
        });
        void patchCard(messageId, settled.markdown, settled.meta).catch((error: unknown) => logError("feishu", "could not patch model card", error));
      }
      return { toast: { type: "success", content: `已切到 ${modelId}（下一轮生效）` } };
    }

    if (kind === "ignore") {
      // "忽略" is an answer, not a dismissal of the card: the click says the owner saw the question.
      const messageId = payload.context?.open_message_id;
      if (messageId !== undefined) {
        void patchCard(messageId, "已忽略", "什么都不变；需要时再说一声。").catch((error: unknown) => logError("feishu", "could not patch ignored card", error));
      }
      return { toast: { type: "info", content: "好，先不开通" } };
    }

    if (kind === "open-chat") {
      const operator = payload.operator?.open_id ?? "";
      if (!isOwnerOperator(operator)) {
        return { toast: { type: "warning", content: `只有 ${ownerName} 可以授权` } };
      }
      const cardMessageId = payload.context?.open_message_id ?? "";
      const typed = typeof value["chatId"] === "string" ? value["chatId"] : "";
      // The note box swallowed the button's own value, so the chat comes from what was recorded
      // when the card went out — the card is about exactly one chat.
      const chatId = typed.length > 0 ? typed : (bridgeState.getPendingChatCard(cardMessageId) ?? "");
      if (chatId.length === 0) return { toast: { type: "error", content: "缺少会话 id" } };
      // One button, one level: the chat becomes a group — everyone in it gets the same tools as
      // the owner — and isolation keeps the owner's memory out of it.
      await setChatLevel(runtime.harness, context, chatId, "group");
      const conversation = await runtime.conversationFor(chatId);
      await setIsolatedPolicy(runtime.harness, context, idNumber(conversation.id)).catch((error: unknown) => logError("feishu", "could not set isolated policy on open-chat", error));
      // A shared group does not need the owner's 16k of headroom: compacting earlier keeps every
      // group turn cheaper, and the transcript it summarizes is public to the group anyway.
      await conversation
        .configure({ compaction: { reserveTokens: 8_192 } }, context)
        .catch((error: unknown) => logError("feishu", "could not set group compaction", error));
      // What was typed in the note box on the card is the group's memory — the same thing
      // `/memo add …` would have written, said once, before anybody in the group says anything.
      const memo = formMemo(payload.action?.form_value);      const noted =
        memo.length === 0
          ? undefined
          : await addChatNote(runtime.harness, context, idNumber(conversation.id), memo).catch((error: unknown) => {
              logError("feishu", "could not keep the note typed on the card", error);
              return undefined;
            });
      // No message of our own into the chat: the people in it learn nothing from being opened,
      // and opening is the owner's business. The question that made this card is the exception —
      // it was dropped when it arrived, so answering it now is the whole point of the button.
      const ask = pendingAsks.claim(chatId);
      if (ask !== undefined) {
        log("feishu", "answering the message that asked for access", {
          chatId,
          sentAt: new Date(ask.at).toISOString(),
        });
        void handle(ask.event, { replay: true }).catch((error: unknown) =>
          logError("feishu", "could not answer the pending ask", error),
        );
      }
      if (cardMessageId.length > 0) {
        void patchCard(
          cardMessageId,
          `✅ 已开放 ${chatId.slice(-6)}`,
          `所有人都能用：查代码 / 库 / 日志；写操作只有 ${ownerName} 能做${noted === undefined ? "" : `。\n群记忆：${noted.total} 条`}`,
        ).catch((error: unknown) => logError("feishu", "could not patch open-chat card", error));
      }
      return {
        toast: {
          type: "success",
          content:
            memo.length === 0
              ? ask === undefined
                ? "已开通，群里不会收到提示"
                : "已开通，群里那句我现在答"
              : noted === undefined
                ? "已开通，但群记忆没写进去（看日志）"
                : `已开通，群记忆记下了（共 ${noted.total} 条）`,
        },
      };
    }

    if (kind === "clarify") {
      const operator = payload.operator?.open_id ?? "";
      const cardId = payload.context?.open_message_id ?? "";
      const chatId = typeof value["chatId"] === "string" ? value["chatId"] : payload.context?.open_chat_id ?? "";
      const choice = typeof value["choice"] === "string" ? value["choice"].trim() : "";
      if (chatId.length === 0 || choice.length === 0 || cardId.length === 0 || operator.length === 0) {
        return { toast: { type: "error", content: "缺少会话或选项信息" } };
      }
      // Permission follows the card's own conversation: a p2p chat stays owner-only, while an
      // opened group lets whoever pressed the button answer, using the same member rules as chat.
      const access = await chatAccess(runtime.harness, context).catch((error: unknown) => {
        logError("feishu", "could not read chat access on card action", error);
        return {} as Record<string, ChatLevel>;
      });
      const level = levelOf(chatId, access, config.feishu.allowedChatIds);
      if (level === "closed") return { toast: { type: "warning", content: "这个会话还没开通" } };
      if (level === "owner" && !isOwnerOperator(operator)) {
        return { toast: { type: "warning", content: `只有 ${ownerName} 可以选择` } };
      }
      const messageId = typeof value["messageId"] === "string" ? value["messageId"] : undefined;
      const threadId = typeof value["threadId"] === "string" && value["threadId"].length > 0 ? value["threadId"] : undefined;
      const question = typeof value["question"] === "string" ? value["question"] : "";
      const options = Array.isArray(value["options"])
        ? value["options"].filter((item): item is string => typeof item === "string" && item.length > 0)
        : [choice];
      const chatType = typeof value["chatType"] === "string" && value["chatType"].length > 0
        ? value["chatType"]
        : level === "group"
          ? "group"
          : "p2p";
      const frozen = settledClarifyCard(question, options, choice);
      forgetPendingClarify(chatId);
      const accepted = await bridgeState.runOnce(`clarify:${cardId}`, async () => {
        log("feishu", "clarify choice pressed", { chatId, cardId, choice });
        const botId = getBotOpenId();
        const event: IncomingMessage = {
          sender: { sender_id: { open_id: operator } },
          message: {
            // Synthetic id avoids colliding with the bot's own cardId in MessageIndex; handle() uses
            // parent_id / cardId for Feishu reply & reaction API calls.
            message_id: `clarify:${cardId}`,
            chat_id: chatId,
            chat_type: chatType,
            message_type: "text",
            content: JSON.stringify({ text: choice }),
            ...(messageId === undefined ? { parent_id: cardId, root_id: cardId } : { parent_id: messageId, root_id: messageId }),
            ...(threadId === undefined ? {} : { thread_id: threadId }),
            ...(chatType === "group" && botId !== undefined ? { mentions: [{ id: { open_id: botId } }] } : {}),
          },
        };
        // Hand off to the normal inbound path so validation, queueing and card settlement are shared.
        void handle(event).catch((error: unknown) =>
          logError("feishu", "could not run clarify choice", error),
        );
        return true;
      });
      if (accepted === undefined) {
        return { toast: { type: "info", content: "已经选过了" }, card: { type: "raw", data: frozen } };
      }
      return { toast: { type: "success", content: `已选择：${choice}` }, card: { type: "raw", data: frozen } };
    }

    if (kind === "clarify-free") {
      const operator = payload.operator?.open_id ?? "";
      const cardId = payload.context?.open_message_id ?? "";
      // Feishu reports form fields in `form_value` (and, depending on version, mirrors them into `value`).
      const raw = payload.action?.form_value?.[CLARIFY_INPUT.name] ?? value[CLARIFY_INPUT.name];
      const typed = typeof raw === "string" ? raw.trim().slice(0, CLARIFY_INPUT.maxLength) : "";
      if (typed.length === 0) return { toast: { type: "warning", content: "先输入内容再点发送" } };
      const cardContext = takeClarifyCard(cardId);
      const chatId = cardContext?.chatId ?? payload.context?.open_chat_id ?? "";
      if (chatId.length === 0 || cardId.length === 0 || operator.length === 0) {
        return { toast: { type: "error", content: "缺少会话信息" } };
      }
      const access = await chatAccess(runtime.harness, context).catch((error: unknown) => {
        logError("feishu", "could not read chat access on card action", error);
        return {} as Record<string, ChatLevel>;
      });
      const level = levelOf(chatId, access, config.feishu.allowedChatIds);
      if (level === "closed") return { toast: { type: "warning", content: "这个会话还没开通" } };
      if (level === "owner" && !isOwnerOperator(operator)) {
        return { toast: { type: "warning", content: `只有 ${ownerName} 可以回答` } };
      }
      const chatType = cardContext?.chatType ?? (level === "group" ? "group" : "p2p");
      const frozen = settledClarifyCard(cardContext?.question ?? "", cardContext?.options ?? [], typed);
      const accepted = await bridgeState.runOnce(`clarify:${cardId}`, async () => {
        log("feishu", "clarify free reply sent", { chatId, cardId, chars: typed.length });
        const botId = getBotOpenId();
        const parentId = cardContext?.messageId ?? cardId;
        const event: IncomingMessage = {
          sender: { sender_id: { open_id: operator } },
          message: {
            message_id: `clarify:${cardId}`,
            chat_id: chatId,
            chat_type: chatType,
            message_type: "text",
            content: JSON.stringify({ text: typed }),
            parent_id: parentId,
            root_id: parentId,
            ...(cardContext?.threadId === undefined ? {} : { thread_id: cardContext.threadId }),
            ...(chatType === "group" && botId !== undefined ? { mentions: [{ id: { open_id: botId } }] } : {}),
          },
        };
        // Same inbound path as a picked option: validation, queueing and card settlement are shared.
        void handle(event).catch((error: unknown) =>
          logError("feishu", "could not run clarify free reply", error),
        );
        return true;
      });
      if (accepted === undefined) {
        return { toast: { type: "info", content: "已经回复过了" }, card: { type: "raw", data: frozen } };
      }
      return {
        toast: { type: "success", content: `已回复：${typed.slice(0, 20)}` },
        card: { type: "raw", data: frozen },
      };
    }

    if (kind === "stop") {
      const operator = payload.operator?.open_id ?? "";
      if (!isOwnerOperator(operator)) return { toast: { type: "warning", content: `只有 ${ownerName} 能停` } };
      const target = Number(value["conversationId"]);
      if (!Number.isFinite(target)) return { toast: { type: "error", content: "缺少会话" } };
      const stopped = await runtime.harness.conversation(toConversationId(target), context).catch((error: unknown) => { logError("feishu", "could not load conversation for stop button", error); return undefined; });
      if (stopped === undefined) return { toast: { type: "error", content: "会话不在了" } };
      // Abort is a request, not an outcome: the run unwinds on its own clock and the settle path
      // repaints the card as 已中断. A message still in line is taken out instead — see
      // stopConversation for why the stop lands on the waiting one.
      const outcome = await stopConversation(runtime, target).catch((error: unknown) => {
        logError("feishu", "card stop failed", error);
        return { cancelled: 0, aborted: false };
      });
      log("feishu", "stop pressed on a card", { conversationId: target, ...outcome });
      return {
        toast: {
          type: "success",
          content:
            outcome.cancelled > 0
              ? `已撤销排队的 ${outcome.cancelled} 条，前面那轮继续跑`
              : "已按停止，正在收尾",
        },
      };
    }

    if (kind === "continue") {
      const operator = payload.operator?.open_id ?? "";
      if (!isOwnerOperator(operator)) return { toast: { type: "warning", content: `只有 ${ownerName} 能继续` } };
      const messageId = typeof value["messageId"] === "string" ? value["messageId"] : "";
      const chatId = payload.context?.open_chat_id ?? "";
      const cardId = payload.context?.open_message_id ?? "";
      if (chatId.length === 0 || cardId.length === 0) {
        return { toast: { type: "error", content: "缺少会话信息" } };
      }
      // A continue runs for minutes and Feishu drops a callback after ~3s: answer now, work later.
      void continueFromCard(chatId, cardId, messageId);
      return { toast: { type: "success", content: "继续中…" } };
    }

    // Answers now carry the panel themselves; this only serves buttons on cards sent before that.
    if (kind === "detail") {
      const messageId = typeof value["messageId"] === "string" ? value["messageId"] : "";
      const chatId = payload.context?.open_chat_id ?? "";
      const details = await readTurnDetails(runtime.harness, context, messageId);
      if (details === undefined) return { toast: { type: "info", content: "这轮没有工具调用记录" } };
      if (chatId.length > 0) {
        // Fire and forget: the callback response has a ~3s budget.
        void im.message
          .create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: chatId,
              msg_type: "interactive",
              content: JSON.stringify(card(renderDetails(details), "🔍 本轮执行详情")),
            },
          })
          .catch((error: unknown) => logError("feishu", "could not send detail card", error));
      }
      return { toast: { type: "success", content: "详情已发送" } };
    }

    const callId = typeof value["approval"] === "string" ? value["approval"] : "";
    const operator = payload.operator?.open_id ?? "";
    const entry = getApproval(callId);
    log("feishu", "card action received", {
      callId: callId.slice(-12),
      operator: operator.slice(-6),
      ok: value["ok"],
      kind,
      name: actionName,
      fields: Object.keys(value).join(","),
      typed: Object.keys(payload.action?.form_value ?? {}).join(","),
      pending: entry !== undefined,
      pendingIds: pendingCount(),
      messageId: payload.context?.open_message_id,
    });
    if (entry === undefined) return { toast: { type: "info", content: "已处理" } };

    if (!isOwnerOperator(operator)) return { toast: { type: "warning", content: `只有 ${ownerName} 可以确认` } };

    const approved = value["ok"] === true;
    // `all` is the blanket answer: one grant that covers every risk class in this
    // conversation except the ones that still ask (sudo, rm -rf, …).
    const blanket = value["all"] === true;
    const key = typeof value["key"] === "string" ? value["key"] : undefined;
    if (approved && (blanket || value["session"] === true) && entry.conversationId !== undefined) {
      const conversationId = entry.conversationId;
      for (const grantedKey of sessionGrantKeys(blanket, key)) {
        void runtime.grantSession(conversationId, grantedKey).catch((error: unknown) =>
          logError("feishu", "could not store session grant", error),
        );
      }
    }
    // The registry decides and tells every surface — this card included, through onSettled. A false
    // therefore means another surface answered in between: this click was simply late.
    if (!resolveApproval(callId, approved, `feishu:${operator.slice(-6)}`, approved ? (blanket ? "all" : value["session"] === true ? "session" : "allow") : "deny")) {
      return { toast: { type: "info", content: "已经处理过了" } };
    }
    log("feishu", "approval answered", { approved, callId: callId.slice(-12), ms: Date.now() - receivedAt });
    void record(runtime.harness, context, {
      kind: "approve",
      who: operator.slice(-6),
      tool: entry.tool,
      chat: entry.surfaceId,
      detail: approved ? "approved" : "denied",
    });
    return { toast: { type: "success", content: approved ? "已允许，继续执行" : "已拒绝" } };
  }

  return { renderAnswerBody, continueFromCard, handleCardAction };
}

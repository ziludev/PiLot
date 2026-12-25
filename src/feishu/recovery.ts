import { config } from "../config.ts";
import { context } from "../runtime-types.ts";
import { log, logError } from "../log.ts";
import { note } from "../core/notes.ts";
import { claimForDelivery, clearCardPending, markCardDelivered, noteCardAttempt, leftoverCards } from "../core/cards.ts";
import { type TurnDetails } from "../core/details.ts";
import { turnEnded } from "../extensions/turn-lifecycle.ts";
import { shouldPingDone } from "./card-builder.ts";
import { clock, duration } from "./card-markdown.ts";
import { WORKING_HEADER, verdictHeader, standaloneHeader } from "./card-status.ts";
import type { FeishuDelivery } from "./delivery.ts";
import type { FeishuCardActions } from "./card-actions.ts";
import type { AgentRuntime } from "../runtime-types.ts";
import { idNumber, toConversationId, toSubmissionId } from "../ids.ts";

export interface FeishuRecoveryDeps {
  BOOT_ID: string;
  deliverAnswer: FeishuDelivery["deliverAnswer"];
  patchCard: FeishuDelivery["patchCard"];
  pingDone: FeishuDelivery["pingDone"];
  renderAnswerBody: FeishuCardActions["renderAnswerBody"];
  runtime: AgentRuntime;
  settleMark: FeishuDelivery["settleMark"];
}

export async function runLeftoverCardRecovery({
  BOOT_ID,
  deliverAnswer,
  patchCard,
  pingDone,
  renderAnswerBody,
  runtime,
  settleMark,
}: FeishuRecoveryDeps): Promise<void> {
    // Only cards from before this process started. A turn that begins while this loop runs creates a
    // placeholder card too, and treating it as a leftover delivered the same finished answer twice.
    const bootedAt = Date.now();
    const leftovers = await leftoverCards(runtime.harness, context, bootedAt).catch((error: unknown) => {
      logError("feishu", "could not read leftover cards for recovery", error);
      return [];
    });
    for (const card of leftovers) {
      if ((card.attempts ?? 0) >= 3) {
        // Feishu rejects the card or the chat (a placeholder written while testing, a group
        // the bot left). Retrying every boot only produced two failed calls per restart.
        logError("feishu", `giving up on a card after ${card.attempts ?? 0} recovery attempts`, {
          cardId: card.cardId,
          chatId: card.chatId,
        });
        await clearCardPending(runtime.harness, context, card.requestId).catch((error: unknown) => logError("feishu", "could not clear abandoned pending card", error));
        continue;
      }
      log("feishu", "unfinished card from previous process", { cardId: card.cardId, submissionId: card.submissionId });
      const startedAt = clock(card.at);
      const elapsed = duration(Date.now() - card.at);
      // A card patch raises no Feishu notification: the live path pings for exactly that reason and
      // this one used to stay silent, so an answer recovered after a restart sat in a card nobody
      // was told about. Same rule as the live turn — a topic thread pings, a group's root message
      // stays quiet, and a run too short to be news stays quiet too.
      const ping = async (text: string): Promise<void> => {
        if (card.messageId === undefined) return;
        if (card.chatType === "group" && card.thread !== true) return;
        if (!shouldPingDone(config.feishu.donePingSeconds, Date.now() - card.at)) return;
        await pingDone(card.chatId, card.messageId, text, { thread: card.thread === true });
      };
      // The 👀 the dead process stamped stays on the message otherwise: the chat would keep showing
      // work in progress for a turn that finished hours ago. Same lie the answered flag prevents.
      const settle = async (answered: boolean): Promise<void> => {
        if (card.messageId === undefined || card.reactionId === undefined) return;
        await settleMark(card.messageId, card.reactionId, answered);
      };
      if (card.submissionId === undefined) {
        await patchCard(
          card.cardId,
          `🔁 进程重启过，这条消息没来得及提交（${startedAt} 发出）。麻烦再发一次。`,
          `🔁 未提交 · ${elapsed} 前`,
          undefined,
          verdictHeader(
            { template: "grey", title: "未提交（进程曾重启）" },
            { subtitle: `${startedAt} 发出`, icon: { token: "time_outlined", color: "neutral" }, tagColor: "neutral" },
          ),
          undefined,
          true,
          { callout: "grey-50" },
        ).catch((error: unknown) => logError("feishu", "could not patch unsubmitted leftover card", error));
        await settle(false);
        await clearCardPending(runtime.harness, context, card.requestId).catch((error: unknown) => logError("feishu", "could not clear unsubmitted pending card", error));
        continue;
      }
      const submissionId = card.submissionId;
      await patchCard(
        card.cardId,
        `🔁 进程重启过，这条任务已在后台恢复。\n\n开始于 ${startedAt}，已跑 ${elapsed}，结果会写进这张卡片。`,
        "",
        undefined,
        {
          ...WORKING_HEADER,
          title: "已恢复，运行中",
          subtitle: `${startedAt} 起`,
          tags: [{ text: elapsed, color: "blue" }],
        },
        undefined,
        false,
        { callout: "blue-50" },
      ).catch((error: unknown) => logError("feishu", "could not patch recovering card", error));
      void (async () => {
        let shouldClear = false;
        try {
          const attempts = await noteCardAttempt(runtime.harness, context, card.requestId).catch((error: unknown) => {
            logError("feishu", "could not increment card recovery attempts", error);
            return 0;
          });
          if (attempts > 3) {
            logError("feishu", `giving up on a card after ${attempts} recovery attempts`, {
              cardId: card.cardId,
              chatId: card.chatId,
            });
            shouldClear = true;
            return;
          }
          const submission = await runtime.harness.submission(
            toSubmissionId(submissionId),
            context,
          );
          if (submission === undefined) {
            shouldClear = true;
            throw new Error("submission gone");
          }
          const settled = await submission.wait(context);
          const conversation = await runtime.harness.conversation(
            toConversationId(card.conversationId),
            context,
          );
          const elapsedMs = Date.now() - card.at;
          const total = duration(elapsedMs);
          // The run may have been resumed by the new process's own turn handler, which delivers the
          // answer and clears the mark. Delivering it here as well is what posted the same message
          // twice — once inside the topic as a card, once in the chat as text.
          // One transition replaces two guards: whichever process moves the card live → delivering
          // posts the answer, and the other finds it taken. `gone` means the live turn already
          // delivered and cleared its mark.
          const taken = await claimForDelivery(runtime.harness, context, card.requestId, BOOT_ID);
          if (!taken.claimed) {
            log("feishu", "recovered answer already taken", { cardId: card.cardId, phase: taken.found });
            // The previous boot posted the answer and died before settling the 👀 and clearing the
            // record (12-17 15:01). Finish those two without posting the answer a second time.
            if (taken.found === "delivered") {
              await settle(card.answered === true);
              await clearCardPending(runtime.harness, context, card.requestId).catch((error: unknown) => logError("feishu", "could not clear delivered pending card", error));
            }
            return;
          }
          if (taken.attempts > 3) {
            logError("feishu", `giving up on a card after ${taken.attempts} recovery attempts`, {
              cardId: card.cardId,
              chatId: card.chatId,
            });
            shouldClear = true;
            return;
          }
          shouldClear = true;
          log("feishu", "recovered delivery footer", `${startedAt} 起 · ${total}`);
          const replyCtx = { replyTo: card.messageId ?? card.cardId, thread: card.thread === true };
          const recoveredDetails = async (): Promise<Omit<TurnDetails, "at"> | undefined> => {
            if (conversation === undefined || settled.entry === undefined) return undefined;
            const steps = await runtime
              .turnSteps(conversation, idNumber(settled.entry), settled.answer as unknown as number)
              .catch((error: unknown) => {
                logError("feishu", "could not read recovered turn steps", error);
                return [];
              });
            if (steps.length === 0) return undefined;
            return { steps, seconds: Math.round(elapsedMs / 100) / 10, costUsd: 0, decisions: [] };
          };
          if (settled.status === "done" && settled.answer !== undefined && conversation !== undefined) {
            const answer = await renderAnswerBody(conversation, settled.answer, settled.entry);
            // Into the card that asked, not a second card beside it: one message, one card. Posting
            // a fresh card left the interrupted one frozen at 处理中 and made the same work appear
            // twice in the chat.
            await deliverAnswer(
              card.chatId,
              card.cardId,
              answer.length > 0 ? answer : "（模型没有返回文本）",
              `🔁 中途进程重启过（${startedAt} 起）`,
              undefined,
              verdictHeader(
                { template: "green", title: "已完成（重启后补发）" },
                { subtitle: `${startedAt} 起`, elapsedMs, icon: { token: "yes_outlined", color: "green" } },
              ),
              await recoveredDetails(),
              replyCtx,
              undefined,
            );
            await markCardDelivered(runtime.harness, context, card.requestId, true).catch((error: unknown) => logError("feishu", "could not mark recovered card delivered", error));
            log("feishu", "recovered answer delivered", { chatId: card.chatId, chars: answer.length, total });
            await ping(`✅ 答完了（重启后补发） · ${total}`);
            await settle(true);
            await note(
              conversation,
              context,
              `进程重启过，把上次那条答完了（${startedAt} 起，${total}）`,
            );
          } else {
            await deliverAnswer(
              card.chatId,
              card.cardId,
              settled.reason === "turn_limit"
                ? `上次那条跑到 ${config.maxTurns} 步上限就停了（工作是接着跑的，进度都在）。回一句「继续」我接着做。`
                : `上次那条没答出来（${settled.reason ?? "unanswered"}）。回一句「继续」我接着做。`,
              `🔁 ${startedAt} 起`,
              undefined,
              standaloneHeader(settled.reason, elapsedMs),
              await recoveredDetails(),
              replyCtx,
              { callout: settled.reason === "turn_limit" ? "orange-50" : "grey-50" },
            );
            await markCardDelivered(runtime.harness, context, card.requestId, false).catch((error: unknown) => logError("feishu", "could not mark unfinished recovered card delivered", error));
            await ping(`❌ 没答完（重启后补发） · ${total}`);
            await settle(false);
          }
        } catch (error) {
          logError("feishu", "could not recover answer", error);
          await deliverAnswer(
            card.chatId,
            card.cardId,
            "上次那条恢复失败，麻烦再发一次。",
            "",
            undefined,
            verdictHeader(
              { template: "red", title: "恢复失败" },
              { subtitle: `${startedAt} 起`, icon: { token: "warning_outlined", color: "red" } },
            ),
            undefined,
            undefined,
            { callout: "red-50" },
          ).catch((error: unknown) => logError("feishu", "could not deliver recovery failure notice", error));
          await markCardDelivered(runtime.harness, context, card.requestId, false).catch((error: unknown) => logError("feishu", "could not mark failed recovery card delivered", error));
          await settle(false);
        } finally {
          if (shouldClear) await clearCardPending(runtime.harness, context, card.requestId).catch((error: unknown) => logError("feishu", "could not clear recovered pending card", error));
          turnEnded(idNumber(card.conversationId));
        }
      })();
    }

}

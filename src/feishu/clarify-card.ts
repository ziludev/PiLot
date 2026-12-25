import { card } from "./card-builder.ts";
import { type CardButton, type CardExtras } from "./card-types.ts";
import { verdictHeader } from "./card-status.ts";
import type { ClarifyReplyContext } from "../extensions/clarify.ts";

/** The free-text box under the option buttons: typing an answer instead of tapping one. */
export const CLARIFY_INPUT: NonNullable<CardExtras["freeInput"]> = {
  name: "clarify_reply",
  placeholder: "不在选项里？也可以直接输入想法",
  maxLength: 500,
  submitLabel: "发送",
  submitKind: "clarify-free",
};

/** Stateless option buttons: everything needed to resume and freeze the card lives in each button's value. */
export function clarifyButtons(
  chatId: string,
  options: readonly string[],
  replyContext?: ClarifyReplyContext,
): CardButton[] {
  const optionList = [...options];
  return optionList.map((choice, index) => ({
    label: choice,
    type: index === 0 ? "primary" : "default",
    value: {
      kind: "clarify",
      chatId,
      choice,
      options: optionList,
      ...(replyContext?.question === undefined ? {} : { question: replyContext.question }),
      ...(replyContext?.replyTo === undefined ? {} : { messageId: replyContext.replyTo }),
      ...(replyContext?.threadId === undefined ? {} : { threadId: replyContext.threadId }),
      ...(replyContext?.chatType === undefined ? {} : { chatType: replyContext.chatType }),
      thread: replyContext?.thread === true,
    },
  }));
}

/** Frozen clarification card after one option is picked: keeps context, disables every button, highlights the chosen one. */
export function settledClarifyCard(
  question: string,
  options: readonly string[],
  chosen: string,
): Record<string, unknown> {
  const body = question.trim().length > 0 ? question.trim() : `已选择：${chosen}`;
  // A typed answer is not one of the options: show it as the picked button so the frozen card
  // still says what was answered.
  const labels = options.length > 0 ? [...options] : [];
  if (!labels.includes(chosen)) labels.push(chosen);
  const buttons: CardButton[] = labels.map((option) => ({
    label: option.length > 40 ? `${option.slice(0, 40)}…` : option,
    type: option === chosen ? "primary" : "default",
    disabled: true,
    value: { kind: "clarify-settled", choice: option },
  }));
  const shown = chosen.length > 60 ? `${chosen.slice(0, 60)}…` : chosen;
  return card(
    body,
    `已选择：${shown}，正在继续处理…`,
    buttons,
    verdictHeader(
      { template: "green", title: "✅ 已确认" },
      { icon: { token: "yes_outlined", color: "green" } },
    ),
    undefined,
    { callout: "grey-50" },
  );
}

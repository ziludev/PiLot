import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { card, verdictHeader, type CardButton, type CardExtras } from "./feishu-card-builder.ts";
import { onTurnFinally } from "./turn-lifecycle.ts";

/**
 * A clarification is not a pending question waiting on a click: the options ride in the card's
 * button values, so a restart keeps every choice pressable. This module only remembers what the
 * current turn's card should show, and the settlement reads it once.
 */

export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_OPTION_CHARS = 24;
export const MAX_QUESTION_CHARS = 200;

export type Clarify = { question: string; options: string[]; at: number };

/** The free-text box under the option buttons: typing an answer instead of tapping one. */
export const CLARIFY_INPUT: NonNullable<CardExtras["freeInput"]> = {
  name: "clarify_reply",
  placeholder: "不在选项里？也可以直接输入想法",
  maxLength: 500,
  submitLabel: "发送",
  submitKind: "clarify-free",
};

const CLARIFIES = new Map<string, Clarify>();

/**
 * What a form submit needs that the option buttons carry in their values: Feishu drops the
 * pressed button's value inside a form, so the free-text submit falls back to this per-card record.
 */
export type ClarifyCardContext = {
  chatId: string;
  question: string;
  options: string[];
  messageId?: string;
  threadId?: string;
  chatType?: string;
  thread?: boolean;
};

const CLARIFY_CARDS = new Map<string, ClarifyCardContext>();
const PENDING_BY_CHAT = new Map<string, { cardId: string; question: string; options: string[] }>();

export function rememberClarifyCard(cardId: string, context: ClarifyCardContext): void {
  CLARIFY_CARDS.set(cardId, context);
  if (CLARIFY_CARDS.size > 64) CLARIFY_CARDS.delete(CLARIFY_CARDS.keys().next().value as string);
  PENDING_BY_CHAT.set(context.chatId, { cardId, question: context.question, options: context.options });
}

/** Reads and clears the free-text context; tells a stale-card freeze there is nothing left to settle. */
export function takeClarifyCard(cardId: string): ClarifyCardContext | undefined {
  const found = CLARIFY_CARDS.get(cardId);
  CLARIFY_CARDS.delete(cardId);
  if (found !== undefined) PENDING_BY_CHAT.delete(found.chatId);
  return found;
}

/** The latest unanswered clarify card in a chat; a typed chat reply settles it like a pick would. */
export function takePendingClarify(
  chatId: string,
): { cardId: string; question: string; options: string[] } | undefined {
  const pending = PENDING_BY_CHAT.get(chatId);
  PENDING_BY_CHAT.delete(chatId);
  return pending;
}

export function forgetPendingClarify(chatId: string): void {
  PENDING_BY_CHAT.delete(chatId);
}

export function claimClarify(key: string, clarify: Clarify): void {
  CLARIFIES.set(key, clarify);
}

/** Reads and clears: the buttons belong to exactly one card. */
export function takeClarify(key: string): Clarify | undefined {
  const clarify = CLARIFIES.get(key);
  CLARIFIES.delete(key);
  return clarify;
}

onTurnFinally((conversationId) => {
  CLARIFIES.delete(String(conversationId));
});

export type NormalizedClarify =
  | { ok: true; question: string; options: string[] }
  | { ok: false; error: string };

/** Trims and bounds the question and options; at least two non-empty options must remain. */
export function normalizeClarify(rawQuestion: string, rawOptions: readonly string[]): NormalizedClarify {
  const question = rawQuestion.trim().slice(0, MAX_QUESTION_CHARS);
  if (question.length === 0) return { ok: false, error: "question 不能为空" };
  const options = rawOptions
    .map((option) => option.trim().slice(0, MAX_OPTION_CHARS))
    .filter((option) => option.length > 0)
    .slice(0, MAX_OPTIONS);
  if (options.length < MIN_OPTIONS) return { ok: false, error: "options 至少需要 2 个非空选项" };
  return { ok: true, question, options };
}

export type ClarifyReplyContext = {
  replyTo?: string;
  thread?: boolean;
  threadId?: string;
  chatType?: string;
  question?: string;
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

const askClarify = defineTool({
  name: "ask_clarify",
  description:
    "把关键缺口变成 2~4 个可点的选项，贴在卡片上让 alex 点一下回答（卡片下方也带输入框，可直接打字回复）。只在确实缺关键条件、且一两句话说不清时用；先调用本工具登记问题和选项，然后用一两句简短文字结束本轮回复提问，不要再调用其他工具。第 1 个选项作为推荐按钮。",
  parameters: obj({
    question: str({ description: "一两句话说明需要确认什么" }),
    options: arr(str({ description: "简短选项，每项不超过 24 字" }), {
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      description: "2~4 个选项，第 1 个是推荐选项",
    }),
  }),
  replay: "safe",
  execute: async (args, api) => {
    const normalized = normalizeClarify(args.question, args.options);
    if (!normalized.ok) {
      return { output: [{ type: "text" as const, text: `参数不合法：${normalized.error}` }] };
    }
    claimClarify(String(api.conversationId), {
      question: normalized.question,
      options: normalized.options,
      at: Date.now(),
    });
    return {
      output: [{ type: "text" as const, text: "已记录澄清选项，请直接用简短文字结束本轮回复，不要再调用其他工具。" }],
    };
  },
});

export const clarifyExtension = defineExtension({ name: "clarify", tools: [askClarify] });

import { config } from "../config.ts";
import { log } from "../log.ts";
import { spanText } from "../core/activity.ts";
import { toolIcon } from "../runtime/steps.ts";
import type { ApprovalRequest, } from "../core/channel.ts";
import type { TurnDetails } from "../core/details.ts";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { CardButton, CardColor, CardHeader, CardHeaderIcon, CardHeaderTag, CardTint, CardExtras } from "./card-types.ts";
import { bodyElements, demoteImages, promptExcerpt } from "./card-markdown.ts";
import { detailPanel, stepHeadline, stripLeadingEmoji } from "./card-status.ts";

/**
 * A failed turn leaves the card with nothing to press, so the only way on was typing "继续"
 * (from a phone, on a long answer). The button submits a continue for the same conversation.
 * `messageId` is the question the card answered, so a second failure stays pressable.
 */
export function continueButton(messageId: string): CardButton[] {
  return [{ label: "继续", value: { kind: "continue", messageId }, type: "primary" }];
}
/**
 * The note box on a "shall I open this group?" card: one line about what the group is for, the
 * thing the owner would otherwise have to send `/memo add …` in the group to say.
 */
export const GROUP_MEMO_INPUT: NonNullable<CardExtras["memo"]> = {
  name: "group_memo",
  placeholder: "群记忆（可选）：这个群的规矩或背景，比如「只讨论 Android 客户端」",
  maxLength: 200,
};

/**
 * The action a form button stands for, written into its `name` as `<kind>_<index>`.
 *
 * Feishu hands a form submit back as the form's fields in `action.value` — the button's own
 * `value` is dropped — so the kind has to survive the trip somewhere, and `name` does.
 */
function formKind(value: JsonObject | undefined): string {
  const kind = value?.["kind"];
  return typeof kind === "string" && /^[a-z][a-z-]*$/.test(kind) ? kind : "action";
}

/** What was typed into the note box, trimmed; cards without a form submit nothing. */
export function formMemo(formValue: Record<string, unknown> | undefined, field: string = GROUP_MEMO_INPUT.name): string {
  const raw = formValue?.[field];
  return typeof raw === "string" ? raw.trim().slice(0, GROUP_MEMO_INPUT.maxLength) : "";
}
const CALLOUT_MAX_CHARS = 800;

/** Element ID targeted by CardKit 2.0 `PUT .../elements/{id}/content` typewriter streaming. */
export const LIVE_BODY_ELEMENT_ID = "live_body";

/** High-risk grant classes that trigger a native Card 2.0 `confirm` modal before executing. */
const HIGH_RISK_GRANT_KEYS = new Set([
  "rm",
  "force-push",
  "reset-hard",
  "branch-delete",
  "git-clean",
  "sudo",
  "disk",
  "raw-device",
  "chmod-777",
  "pipe-to-shell",
  "npm-publish",
  "gh-write",
  "power",
]);

/** Builds a CardKit 2.0 streaming card envelope with a mutable `live_body` markdown element. */
export function streamingCard(
  initialMarkdown: string,
  options: {
    header?: CardHeader;
    prompt?: string;
    buttons?: CardButton[];
  } = {},
): Record<string, unknown> {
  const clean = demoteImages(initialMarkdown);
  const summary = cardSummary(clean, options.header);
  const elements: Array<Record<string, unknown>> = [];
  const excerpt = options.prompt !== undefined ? demoteImages(promptExcerpt(options.prompt)) : "";
  if (excerpt.length > 0) {
    elements.push({ tag: "markdown", content: `💬 ${excerpt}`, text_size: "notation" });
  }
  elements.push({
    tag: "markdown",
    element_id: LIVE_BODY_ELEMENT_ID,
    content: clean.length > 0 ? clean : "处理中…",
  });
  if (options.buttons !== undefined && options.buttons.length > 0) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: options.buttons.map((button) => ({
        tag: "column",
        width: "auto",
        elements: [renderButtonElement(button)],
      })),
    });
  }
  return {
    schema: "2.0",
    config: {
      streaming_mode: true,
      streaming_config: {
        print_frequency_ms: { default: 50 },
        print_step: { default: 2 },
        print_strategy: "fast",
      },
      update_multi: true,
      width_mode: "fill",
      ...(summary.length === 0 ? {} : { summary: { content: summary } }),
    },
    ...(options.header === undefined ? {} : { header: buildHeader(options.header) }),
    body: cardBody(elements),
  };
}

function renderButtonElement(
  button: CardButton,
  options: { fill?: boolean; formName?: string } = {},
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: button.label },
    type: button.type ?? "default",
    ...(options.fill ? { width: "fill" } : {}),
    ...(button.disabled ? { disabled: true } : {}),
    ...(button.icon === undefined
      ? {}
      : {
          icon: {
            tag: "standard_icon",
            token: button.icon.token,
            ...(button.icon.color === undefined ? {} : { color: button.icon.color }),
          },
        }),
    ...(button.confirm === undefined || button.disabled
      ? {}
      : {
          confirm: {
            title: { tag: "plain_text", content: button.confirm.title },
            text: { tag: "plain_text", content: button.confirm.text },
          },
        }),
    hover_tips: { tag: "plain_text", content: button.label },
    value: button.value,
    ...(options.formName === undefined ? {} : { name: options.formName, form_action_type: "submit" }),
  };
}

function buildHeader(header: CardHeader): Record<string, unknown> {
  return {
    template: header.template,
    title: { tag: "plain_text", content: header.title },
    ...(header.subtitle !== undefined && header.subtitle.trim().length > 0
      ? { subtitle: { tag: "plain_text", content: header.subtitle.trim() } }
      : {}),
    ...(header.icon === undefined
      ? {}
      : {
          icon: {
            tag: "standard_icon",
            token: header.icon.token,
            ...(header.icon.color === undefined ? {} : { color: header.icon.color }),
          },
        }),
    ...(header.tags === undefined || header.tags.length === 0
      ? {}
      : {
          text_tag_list: header.tags.slice(0, 3).map((tag) => ({
            tag: "text_tag",
            text: { tag: "plain_text", content: tag.text },
            ...(tag.color === undefined ? {} : { color: tag.color }),
          })),
        }),
  };
}

const cardBody = (elements: Array<Record<string, unknown>>): Record<string, unknown> => ({
  direction: "vertical", padding: "12px 16px 12px 16px", vertical_spacing: "10px", elements,
});

function calloutBox(tint: CardTint, elements: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    tag: "column_set", flex_mode: "stretch", background_style: tint, horizontal_spacing: "8px",
    columns: [{ tag: "column", width: "weighted", weight: 1, vertical_spacing: "8px", padding: "12px 14px 12px 14px", elements }],
  };
}

function canCallout(elements: Array<Record<string, unknown>>, body: string): boolean {
  if (body.length > CALLOUT_MAX_CHARS) return false;
  return elements.every((element) => element["tag"] === "markdown");
}

/**
 * Card JSON **2.0**, and every card goes through here.
 *
 * 2.0 is what makes the detail block possible at all: `collapsible_panel` has no 1.0 form, and
 * without it the steps of a turn either vanished or turned every answer into a form to fill in.
 * 2.0 also *forbids* `note` and `action` (the API answers 200861), so the meta line is a
 * notation-size markdown and the buttons sit in a `column_set`.
 *
 * Do not read a card back with `im.message.get` to check how it looks: Feishu hands a 2.0 message
 * back in the legacy shape, and every element list becomes 「请升级至最新版本客户端，以查看内容」.
 * That placeholder is the read API talking, not the client — a card that renders perfectly still
 * reads back that way.
 */
export function card(
  markdown: string,
  meta?: string,
  buttons?: CardButton[],
  header?: CardHeader,
  details?: Omit<TurnDetails, "at">,
  extras?: CardExtras,
): Record<string, unknown> {
  const elementsFor = (
    body: string,
    trail?: Omit<TurnDetails, "at">,
    cardExtras?: CardExtras,
  ): Array<Record<string, unknown>> => {
    const rawElements = bodyElements(body);
    const bodyList: Array<Record<string, unknown>> =
      cardExtras?.callout !== undefined && canCallout(rawElements, body)
        ? [calloutBox(cardExtras.callout, rawElements)]
        : rawElements;
    const excerpt = cardExtras?.prompt !== undefined ? demoteImages(promptExcerpt(cardExtras.prompt)) : "";
    const elements: Array<Record<string, unknown>> =
      excerpt.length > 0
        ? [{ tag: "markdown", content: `💬 ${excerpt}`, text_size: "notation" }, ...bodyList]
        : bodyList;
    const footerElements: Array<Record<string, unknown>> = [];
    if (trail !== undefined && (trail.steps.length > 0 || (trail.decisions?.length ?? 0) > 0 || (trail.stages?.length ?? 0) > 0)) {
      footerElements.push(detailPanel(trail));
    }
    if (meta !== undefined && meta.trim().length > 0) {
      footerElements.push({ tag: "markdown", content: demoteImages(meta), text_size: "notation" });
    }
    if (cardExtras?.select !== undefined && cardExtras.select.options.length > 0) {
      const select = cardExtras.select;
      footerElements.push({
        tag: "select_static",
        name: select.name,
        width: "fill",
        placeholder: { tag: "plain_text", content: select.placeholder },
        ...(select.initialOption === undefined ? {} : { initial_option: select.initialOption }),
        options: select.options.map((option) => ({
          text: { tag: "plain_text", content: option.label },
          value: option.value,
        })),
        value: select.value,
      });
    }
    if (buttons !== undefined && buttons.length > 0) {
      const inForm = cardExtras?.memo !== undefined;
      // Short action buttons (e.g. 允许 / 拒绝 / 继续) sit on one row; longer option labels
      // (such as ask_clarify choices) stack full-width so Feishu never truncates them to `...`.
      const stackVertically = !inForm && buttons.some((button) => button.label.length > 8);
      const makeButton = (button: CardButton, index: number, fill: boolean): Record<string, unknown> =>
        renderButtonElement(button, {
          fill,
          ...(inForm ? { formName: `${formKind(button.value)}_${index}` } : {}),
        });
      if (stackVertically) {
        for (const [index, button] of buttons.entries()) {
          footerElements.push(makeButton(button, index, true));
        }
      } else {
        const row: Record<string, unknown> = {
          tag: "column_set",
          flex_mode: "flow",
          horizontal_spacing: "8px",
          columns: buttons.map((button, index) => ({
            tag: "column",
            width: "auto",
            elements: [makeButton(button, index, false)],
          })),
        };
        // A form is the only element Feishu collects text in, and a button has to sit inside it for
        // the typed text to come back as `action.form_value`. Without a note box the row is unchanged.
        footerElements.push(
          cardExtras?.memo === undefined
            ? row
            : {
                tag: "form",
                // Feishu refuses a form whose name repeats a field name (`name(group_memo) duplicate`),
                // and the field's name is the key the answer comes back under.
                name: `${cardExtras.memo.name}_form`,
                elements: [
                  {
                    tag: "input",
                    name: cardExtras.memo.name,
                    placeholder: { tag: "plain_text", content: cardExtras.memo.placeholder },
                    max_length: cardExtras.memo.maxLength,
                    width: "fill",
                  },
                  row,
                ],
              },
        );
      }
    }
    if (cardExtras?.freeInput !== undefined) {
      const input = cardExtras.freeInput;
      footerElements.push({
        tag: "form",
        // Feishu refuses a form whose name repeats a field name.
        name: `${input.name}_form`,
        elements: [
          {
            tag: "input",
            name: input.name,
            placeholder: { tag: "plain_text", content: input.placeholder },
            max_length: input.maxLength,
            width: "fill",
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: input.submitLabel },
            type: "default",
            width: "fill",
            name: `${input.submitKind}_0`,
            form_action_type: "submit",
          },
        ],
      });
    }
    if (footerElements.length > 0 && elements.length > 0) {
      // Keep the answer prose visually separate from collapsible traces, meta, and actions.
      elements.push({ tag: "hr" });
    }
    elements.push(...footerElements);
    return elements;
  };
  // Cleaned once, here, so the summary line and the body agree and nothing downstream has to
  // remember. `bodyElements` cleans again on its own: the panel and every other element list come
  // through it, and a caller that builds markdown elsewhere must not be able to poison a card.
  const clean = demoteImages(markdown);
  const summary = cardSummary(clean, header);
  const envelope = (
    body: string,
    trail?: Omit<TurnDetails, "at">,
    cardExtras?: CardExtras,
  ): Record<string, unknown> => ({
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "fill",
      // What the chat list and a push notification show instead of the first line of the body.
      ...(summary.length === 0 ? {} : { summary: { content: summary } }),
    },
    ...(header === undefined ? {} : { header: buildHeader(header) }),
    body: cardBody(elementsFor(body, trail, cardExtras)),
  });

  let draft = envelope(clean, details, extras);
  if (cardBytes(draft) <= CARD_BUDGET_BYTES) return draft;
  // The trail gives way first: the answer is why the message exists, the steps are footnotes.
  if (details !== undefined && details.steps.length > 0) {
    const total = details.steps.length;
    const slim = { ...details, steps: details.steps.slice(-CARD_PANEL_STEPS).map((step) => ({ ...step, preview: "" })) };
    draft = envelope(markdown, slim, extras);
    if (cardBytes(draft) <= CARD_BUDGET_BYTES) {
      log("feishu", "card over budget, step panel trimmed", { steps: total, kept: CARD_PANEL_STEPS, bytes: cardBytes(draft) });
      return draft;
    }
    draft = envelope(`${clean}\n\n> 这轮跑了 ${total} 步，卡片放不下就没列出来`, undefined, extras);
    if (cardBytes(draft) <= CARD_BUDGET_BYTES) {
      log("feishu", "card over budget, step panel dropped", { steps: total, bytes: cardBytes(draft) });
      return draft;
    }
  }
  if (extras !== undefined) {
    draft = envelope(clean, undefined, undefined);
    if (cardBytes(draft) <= CARD_BUDGET_BYTES) return draft;
  }
  // Then the words, a slice at a time: an answer that got shorter still beats one that never
  // arrives, and 230099 is what a card that was too long used to answer with.
  let body = clean;
  for (let guard = 0; guard < 12 && cardBytes(draft) > CARD_BUDGET_BYTES && body.length > 200; guard += 1) {
    body = `${body.slice(0, Math.max(200, Math.floor(body.length * 0.7)))}\n\n…（太长，后面截掉了）`;
    draft = envelope(body, undefined, undefined);
  }
  log("feishu", "card trimmed to fit", { bytes: cardBytes(draft), chars: body.length });
  return draft;
}
/** True when `now` falls inside a `HH:MM-HH:MM` window in Asia/Shanghai; `"off"` or empty returns false. */
export function inQuietHours(spec: string, now = new Date()): boolean {
  const trimmed = spec.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "off") return false;
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (match === null) return false;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  if (Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3]) > 23 || Number(match[4]) > 59) return false;
  if (start === end) return false;
  const clockText = now.toLocaleTimeString("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const [hh, mm] = clockText.split(":").map(Number);
  const current = (hh ?? 0) * 60 + (mm ?? 0);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

/**
 * A done-ping is news only when the run was long enough to have been waited on. `0` disables the
 * pings entirely — the recovery path used to compare against 0 and so pinged on every restart.
 */
export function shouldPingDone(donePingSeconds: number, elapsedMs: number): boolean {
  if (donePingSeconds <= 0) return false;
  return elapsedMs >= donePingSeconds * 1000;
}

/** Maps a notice's leading severity icon to a matching Feishu card header colour. */
export function noticeHeader(head: string): CardHeader {
  const clean = head.replace(/[*`#]/g, "").trim().slice(0, 80);
  const title = clean || "通知";
  if (/^[🔴❌]/.test(clean)) return { title, template: "red" };
  if (/^[⚠️⏸️⏳]/.test(clean)) return { title, template: "orange" };
  if (/^✅/.test(clean)) return { title, template: "green" };
  return { title, template: "blue" };
}

/** Feishu answers 230099 for a card whose JSON passes 30KB, and the envelope and escaping eat
 *  into that. A 9000-character CJK answer is 27KB before the step panel is added. */
export const CARD_BUDGET_BYTES = 28_000;

/** How many steps survive when the panel has to shrink: the newest ones say what went wrong. */
export const CARD_PANEL_STEPS = 6;

function cardBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** The one line a chat list shows. The header already says what this card is; without one, the
 *  first line of the answer is the best summary there is. */
function cardSummary(markdown: string, header?: CardHeader): string {
  if (header !== undefined) return header.title;
  const first =
    markdown
      .split("\n")
      .map((line) => line.replace(/[#>*_`|~\-\s]+/g, " ").trim())
      .find((line) => line.length > 0) ?? "";
  return first.length > 40 ? `${first.slice(0, 40)}…` : first;
}

export function renderDetails(details: TurnDetails): string {
  const lines = details.steps.map((step, index) => {
    const mark = step.ok ? "✅" : "⚠️";
    // A tool's output is whatever the tool printed: aligned columns and pipes included, which the
    // card markdown would flatten. The panel body goes through the same element conversion.
    return `${index + 1}. ${mark} ${stepHeadline(step)}\n\n${step.preview.length > 0 ? step.preview : "（无输出）"}`;
  });
  const header = `本轮用了 **${details.steps.length}** 个工具，耗时 **${details.seconds}s**${
    details.costUsd > 0.00005 ? `，花费 **$${details.costUsd.toFixed(4)}**` : ""
  }`;
  return `${header}\n\n${lines.join("\n\n")}`;
}

/**
 * How a pending approval ended. A settled card keeps the request it was asking about and freezes
 * the answers instead of being replaced by one line: 「✅ 已允许」 alone tells a reader a week later
 * nothing about what they allowed, and in a chat history the line loses the call it referred to.
 * AskHuman's Feishu/DingTalk cards settle the same way — buttons disabled, the used one still
 * highlighted — and we had been doing the Telegram shape (whole card overwritten by a sentence).
 */
export type ApprovalOutcome = {
  ok: boolean;
  /** Which surface answered; `timeout` and `shutdown` mean nobody did. */
  by: "feishu" | "client" | "timeout" | "shutdown";
  /** How long the request waited before it was answered. */
  waitedMs?: number;
  /** Which answer was used: allow / session / all / deny. */
  pick?: string;
};

type ApprovalAnswer = {
  pick: "allow" | "session" | "all" | "deny";
  label: string;
  type: "primary" | "default" | "danger";
  value: JsonObject;
};

function approvalAnswers(request: ApprovalRequest): ApprovalAnswer[] {
  return [
    { pick: "allow", label: "允许", type: "primary", value: { approval: request.callId, ok: true } },
    // One chat deliberately writing outside the workspace should not raise this
    // card per file. Two answers: this class of call, or everything but the
    // classes that destroy data.
    ...(request.grantKey === undefined
      ? []
      : [
          {
            pick: "session" as const,
            label: "本会话允许这类",
            type: "default" as const,
            value: { approval: request.callId, ok: true, session: true, key: request.grantKey },
          },
          {
            pick: "all" as const,
            label: "本会话全部允许",
            type: "default" as const,
            value: { approval: request.callId, ok: true, session: true, all: true, key: request.grantKey },
          },
        ]),
    { pick: "deny", label: "拒绝", type: "danger", value: { approval: request.callId, ok: false } },
  ];
}

/** The verdict a settled card carries in place of the 「Xs 内不选则视为拒绝」 countdown. */
export function approvalVerdict(
  request: ApprovalRequest,
  outcome: ApprovalOutcome,
): { template: string; title: string; line: string } {
  if (outcome.by === "shutdown") {
    return { template: "grey", title: "⏹️ 未确认就已结束", line: "> 等待确认时服务重启了，这次调用没有执行" };
  }
  if (outcome.by === "timeout") {
    return {
      template: "grey",
      title: "⏹️ 超时未确认，已按拒绝处理",
      line: `> ${Math.round(request.timeoutMs / 1000)}s 内没人回答，${request.tool} 没有执行`,
    };
  }
  const answers = approvalAnswers(request);
  // A caller that only knows yes/no still gets the right label: the grant buttons say 「允许」 too,
  // and claiming 「本会话允许这类」 for a plain allow would overstate what is now permitted.
  const answer =
    answers.find((item) => item.pick === outcome.pick) ??
    answers.find((item) => item.pick === (outcome.ok ? "allow" : "deny"))!;
  const who = outcome.by === "client" ? "桌面客户端" : "飞书";
  const waited = outcome.waitedMs !== undefined && outcome.waitedMs > 0 ? `，等了 ${spanText(outcome.waitedMs)}` : "";
  return outcome.ok
    ? { template: "green", title: `✅ 已允许 · ${answer.label}`, line: `> ${who}选了「${answer.label}」${waited}` }
    : { template: "red", title: "🛑 已拒绝", line: `> ${who}选了「拒绝」${waited}` };
}

export function approvalCard(request: ApprovalRequest, outcome?: ApprovalOutcome): Record<string, unknown> {
  const settled = outcome !== undefined;
  const verdict = outcome === undefined ? undefined : approvalVerdict(request, outcome);
  // Nobody picked anything when it timed out or died: every button flattens, none of them is
  // shown as the answer that was used.
  const nobodyAnswered = settled && (outcome.by === "timeout" || outcome.by === "shutdown");
  const picked = settled && !nobodyAnswered ? (outcome.pick ?? (outcome.ok ? "allow" : "deny")) : undefined;
  const highRisk = request.grantKey !== undefined && HIGH_RISK_GRANT_KEYS.has(request.grantKey);
  const buttons = approvalAnswers(request).map((answer) => {
    const icon: CardHeaderIcon =
      answer.pick === "deny"
        ? { token: "close_outlined" }
        : answer.pick === "allow"
          ? { token: "yes_outlined" }
          : { token: "lock_outlined" };
    const confirm =
      settled
        ? undefined
        : answer.pick === "all"
          ? {
              title: "确认开启本会话全部允许？",
              text: "开启后，本会话中除高危销毁操作外将跳过审批提示，确认继续？",
            }
          : highRisk && (answer.pick === "allow" || answer.pick === "session")
            ? {
                title: "确认执行高危操作？",
                text: `${request.tool}：${request.reason}`,
              }
            : undefined;
    return renderButtonElement({
      label: answer.label,
      // Every button is frozen once answered; the one that was used keeps its colour, so the settled
      // card still reads as 「this is what I picked」 instead of four identical grey rectangles.
      type: settled ? (answer.pick === picked ? answer.type : "default") : answer.type,
      disabled: settled,
      icon,
      confirm,
      value: answer.value,
    });
  });
  const sourceText =
    request.chatTitle !== undefined && request.chatTitle.trim().length > 0
      ? request.chatTitle.trim()
      : request.surfaceId.length > 0
        ? request.surfaceId
        : undefined;
  const headerTemplate = (verdict?.template ?? "orange") as CardHeader["template"];
  const headerIcon: CardHeaderIcon = !settled
    ? { token: "warning_outlined", color: "orange" }
    : nobodyAnswered
      ? { token: "time_outlined", color: "neutral" }
      : outcome.ok
        ? { token: "yes_outlined", color: "green" }
        : { token: "warning_outlined", color: "red" };
  const waitedBadge =
    settled && outcome.waitedMs !== undefined && outcome.waitedMs > 0 ? spanText(outcome.waitedMs) : undefined;
  const headerTags: CardHeaderTag[] = !settled
    ? [{ text: "permission", color: "orange" }]
    : nobodyAnswered
      ? [{ text: outcome.by === "timeout" ? "timeout" : "interrupted", color: "neutral" }]
      : waitedBadge !== undefined
        ? [{ text: waitedBadge, color: outcome.ok ? "green" : "red" }]
        : [];
  const calloutTint: CardTint = !settled ? "orange-50" : nobodyAnswered ? "grey-50" : outcome.ok ? "green-50" : "red-50";
  const header = buildHeader({
    template: headerTemplate,
    title: verdict === undefined ? "需要授权确认" : stripLeadingEmoji(verdict.title),
    ...(sourceText === undefined ? {} : { subtitle: sourceText }),
    icon: headerIcon, tags: headerTags,
  });
  return {
    schema: "2.0", config: { update_multi: true, width_mode: "fill" }, header,
    body: cardBody([
      calloutBox(calloutTint, [
        { tag: "markdown", content: `${toolIcon(request.tool)} **${request.tool}** — ${request.reason}` },
        ...(request.grantKey === undefined
          ? []
          : [
              {
                tag: "markdown",
                content: `风险分类：\`${request.grantKey}\`${highRisk ? " · 高危（需二次确认）" : ""}`,
                text_size: "notation",
              },
            ]),
        { tag: "markdown", content: "```\n" + request.summary.slice(0, 1200) + "\n```" },
      ]),
      { tag: "hr" },
      { tag: "markdown", content: verdict?.line ?? `${Math.round(request.timeoutMs / 1000)}s 内不选则视为拒绝`, text_size: "notation" },
      { tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns: buttons.map((button) => ({ tag: "column", width: "auto", elements: [button] })) },
    ]),
  };
}

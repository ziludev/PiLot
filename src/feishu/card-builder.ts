import { config } from "../config.ts";
import { formatDecision } from "../decisions.ts";
import { log } from "../log.ts";
import { spanText } from "../activity.ts";
import { skillOf, toolIcon } from "../steps.ts";

export const MAX_CARD_CHARS = 9_000;

import type { JsonObject } from "@earendil-works/pi-durable";
import type { ApprovalRequest } from "../channel.ts";
import type { TurnDetails } from "../details.ts";

export type CardButton = { label: string; value: JsonObject; type?: "primary" | "danger" | "default"; disabled?: boolean };

/**
 * A failed turn leaves the card with nothing to press, so the only way on was typing "继续"
 * (from a phone, on a long answer). The button submits a continue for the same conversation.
 * `messageId` is the question the card answered, so a second failure stays pressable.
 */
export function continueButton(messageId: string): CardButton[] {
  return [{ label: "继续", value: { kind: "continue", messageId }, type: "primary" }];
}

export type CardColor =
  | "neutral"
  | "blue"
  | "turquoise"
  | "lime"
  | "orange"
  | "violet"
  | "indigo"
  | "wathet"
  | "green"
  | "yellow"
  | "red"
  | "purple"
  | "carmine";

export type CardHeaderTag = { text: string; color?: CardColor };
export type CardHeaderIcon = { token: string; color?: CardColor };
export type CardHeader = {
  template: "green" | "orange" | "grey" | "red" | "blue";
  title: string;
  subtitle?: string;
  icon?: CardHeaderIcon;
  tags?: CardHeaderTag[];
};

export type CardTint = "green-50" | "orange-50" | "red-50" | "blue-50" | "grey-50";
export type CardExtras = {
  /** Wraps short, table-free bodies in a tinted container matching the card status. */
  callout?: CardTint;
  /** Triggering user message excerpt rendered as a multi-line quote at the top of the card body. */
  prompt?: string;
  /**
   * An optional note box above the buttons. Feishu only collects text in a form, and a button in a
   * form submits it, so the buttons move into the form when this is set.
   */
  memo?: { name: string; placeholder: string; maxLength: number };
  /**
   * A text box with its own submit button, kept outside the option buttons' way (an ask_clarify card
   * is answered by typing as well as by tapping). Feishu drops a form button's `value`, so the
   * submit kind rides in the button's `name` (`<submitKind>_0`).
   */
  freeInput?: { name: string; placeholder: string; maxLength: number; submitLabel: string; submitKind: string };
};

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

/**
 * The band a card wears while the turn runs. A patch replaces the whole card, so every live patch
 * has to carry it again — otherwise the header exists only until the first update 15s later.
 */
export const WORKING_HEADER: CardHeader = {
  template: "blue",
  title: "处理中",
  icon: { token: "time_outlined", color: "blue" },
};

function stripLeadingEmoji(title: string): string {
  return title.replace(/^(?:✅|⚠️|❌|⏸️|⏹️|⏳|🗑️|🔁|🔴)\s*/u, "").trim() || title;
}

export const CARD_BRAND = "PiLot";

const PROMPT_EXCERPT_MAX = 140;

/** Condenses a triggering user prompt into a clean multi-line excerpt for the card top without single-line header truncation. */
export function promptExcerpt(raw: string, max = PROMPT_EXCERPT_MAX): string {
  return digestOf(raw, max);
}

export function shortModelLabel(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

export function verdictHeader(
  base: { template: "green" | "orange" | "grey" | "red" | "blue"; title: string },
  opts: {
    subtitle?: string;
    elapsedMs?: number;
    icon?: CardHeaderIcon;
    tagColor?: CardColor;
    extraTags?: CardHeaderTag[];
  } = {},
): CardHeader {
  const cleanTitle = stripLeadingEmoji(base.title);
  const tagText = opts.elapsedMs !== undefined && opts.elapsedMs > 0 ? spanText(opts.elapsedMs) : undefined;
  const defaultTagColor: CardColor = base.template === "grey" ? "neutral" : base.template;
  const tags: CardHeaderTag[] = [
    ...(tagText === undefined ? [] : [{ text: tagText, color: opts.tagColor ?? defaultTagColor }]),
    ...(opts.extraTags ?? []),
  ];
  return {
    template: base.template,
    title: cleanTitle,
    ...(opts.subtitle !== undefined && opts.subtitle.trim().length > 0 ? { subtitle: opts.subtitle.trim() } : {}),
    ...(opts.icon === undefined ? {} : { icon: opts.icon }),
    ...(tags.length === 0 ? {} : { tags: tags.slice(0, 3) }),
  };
}
/**
 * Feishu's own two status marks on the message a turn answers. They live outside the card on
 * purpose: a card patch is silent, so in a group these ticks are what a passer-by reads without
 * opening the thread.
 */
export const REACTION_WORKING = "OnIt";
export const REACTION_DONE = "DONE";

/** Why a run stopped, in words a person uses. The enum stays in the log and in the transcript. */
export function stopReason(reason: string | undefined): string {
  if (reason === undefined || reason === "unanswered") return "模型没给出答案";
  if (reason === "turn_limit") return `跑到 ${config.maxTurns} 步上限`;
  if (reason === "aborted") return "被叫停了";
  return reason;
}

/** The band on a card that is not the turn's own: a recovered answer arrives as a new message. */
export function standaloneHeader(reason: string | undefined, elapsedMs?: number): CardHeader {
  return reason === "turn_limit"
    ? verdictHeader(
        { template: "orange", title: `到了 ${config.maxTurns} 步上限` },
        { elapsedMs, icon: { token: "warning_outlined", color: "orange" } },
      )
    : verdictHeader(
        { template: "grey", title: "这轮没跑完" },
        { elapsedMs, icon: { token: "warning_outlined", color: "neutral" }, tagColor: "neutral" },
      );
}

/**
 * The steps of a turn as a folded panel in the answer card itself. It used to be a 「查看详情」
 * button — only in 1:1 chats, and it answered with a second card, so a group never saw the work
 * at all and every answer looked like a form to fill in.
 */
/** `**bash** \`git status\``: the tool keeps its own name, the hint is what tells two rows apart.
 *  A backtick in the command would end the inline code span early, so it becomes a quote. */
export function stepHeadline(step: { name: string; hint?: string }): string {
  const hint = (skillOf(step.hint) ?? (step.hint ?? "").replace(/`/g, "'")).trim();
  return hint.length === 0 ? `${toolIcon(step.name)} **${step.name}**` : `${toolIcon(step.name, hint)} **${step.name}** \`${hint}\``;
}

/** The panel is a footnote, not a second copy of the answer: a 60-step turn shown in full is a
 *  card nobody scrolls. Past this much output the older steps keep their headline and lose their
 *  text; past this many steps the oldest ones collapse into a count. */
export const PANEL_PREVIEW_CHARS = 6_000;
export const PANEL_MAX_STEPS = 40;

/** `bash ×12、read ×3` — what happened before the part that is still listed. */
function toolTally(steps: Array<{ name: string }>): string {
  const counts = new Map<string, number>();
  for (const step of steps) counts.set(step.name, (counts.get(step.name) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name} ×${count}`).join("、");
}

export function detailPanel(details: Omit<TurnDetails, "at">): Record<string, unknown> {
  const shown = details.steps.slice(-PANEL_MAX_STEPS);
  const dropped = details.steps.length - shown.length;
  // Preview budget goes to the newest steps first: the end of a turn is what is being read.
  const withPreview = new Set<number>();
  let budget = PANEL_PREVIEW_CHARS;
  for (let index = shown.length - 1; index >= 0; index -= 1) {
    const size = (shown[index]?.preview ?? "").length;
    if (size > budget) continue;
    budget -= size;
    withPreview.add(index);
  }
  const lines = shown.map((step, index) => {
    const mark = step.ok ? "✅" : "⚠️";
    // A tool's output is whatever the tool printed: aligned columns and pipes included, which the
    // card markdown would flatten. The panel body goes through the same element conversion.
    const preview = withPreview.has(index) ? (step.preview.length > 0 ? step.preview : "（无输出）") : "（输出略）";
    return `${dropped + index + 1}. ${mark} ${stepHeadline(step)}\n\n${preview}`;
  });
  if (dropped > 0) lines.unshift(`更早的 ${dropped} 步：${toolTally(details.steps.slice(0, dropped))}`);
  // The trail goes first: "why it took two minutes" is read before "what it ran".
  const decisionLines = (details.decisions ?? []).map(formatDecision);
  const stageLines = (details.stages ?? []).map((line) => line.trim()).filter((line) => line.length > 0);
  const promptText = details.prompt?.trim() ?? "";
  const promptClipped =
    promptText.length > 1_500 ? `${promptText.slice(0, 1_500).trimEnd()}…` : promptText;
  const body = [
    ...(promptClipped.length > 0 ? ["**触发消息**", promptClipped] : []),
    ...(stageLines.length > 0 ? ["**阶段进度**", ...stageLines] : []),
    ...(decisionLines.length > 0 ? ["**决策**", ...decisionLines] : []),
    ...lines,
  ];
  // Steps and decisions only. The duration lives in the ping under the card — the one place a
  // reader can see it — and printing it here as well made the two messages stutter at each other.
  // Money never belonged in a panel header nobody opens it for.
  const summary = `${details.steps.length} 步${decisionLines.length > 0 ? ` · ${decisionLines.length} 次决策` : ""}`;
  // No `table` elements in here: Feishu answers 230099 / 200621 ("type of element is not supported
  // tag: table, path: ROOT -> elements -> [n](tag: collapsible_panel) …") and the whole patch is
  // rejected, so the card keeps whatever it showed before the turn. A table in a panel body falls
  // back to a fenced block, which the panel does draw.
  const elements = bodyElements(body.join("\n\n"), { tables: false });
  if (details.seconds > 0 || details.costUsd > 0.00005 || (details.model !== undefined && details.model.length > 0)) {
    const metaParts: string[] = [];
    if (details.seconds > 0) metaParts.push(`耗时 ${spanText(details.seconds * 1000)}`);
    if (details.costUsd > 0.00005) metaParts.push(`花费 $${details.costUsd.toFixed(4)}`);
    if (details.model !== undefined && details.model.length > 0) metaParts.push(`模型 ${details.model}`);
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: metaParts.join(" · "), text_size: "notation" });
  }
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "markdown", content: `**本轮执行详情** · ${summary}` },
      background_color: "grey", padding: "6px 10px 6px 10px", vertical_align: "center",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      icon_position: "right", icon_expanded_angle: -180,
    },
    border: { color: "grey", corner_radius: "8px" },
    vertical_spacing: "8px", padding: "10px 12px 10px 12px", elements,
  };
}

/** A markdown table, as a card needs it: Feishu's markdown has no table syntax, so a table in an
 *  answer turns into a wall of pipes unless it becomes a real `table` element. */
type TableBlock = { columns: string[]; rows: string[][] };

// `|---|:---:|---:|` — the row that turns the line above it into a header.
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  // A `\|` inside a cell is the author escaping a pipe, not a column break.
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** Splits markdown into text chunks and tables, in order. Text keeps its own newlines. */
export function splitTables(markdown: string): Array<string | TableBlock> {
  const lines = markdown.split("\n");
  const parts: Array<string | TableBlock> = [];
  let text: string[] = [];
  const flush = (): void => {
    if (text.length > 0) parts.push(text.join("\n"));
    text = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? "";
    const rule = lines[index + 1] ?? "";
    if (!header.includes("|") || !TABLE_RULE.test(rule)) {
      text.push(header);
      continue;
    }
    const columns = cells(header);
    const rows: string[][] = [];
    index += 2;
    for (; index < lines.length; index += 1) {
      const row = lines[index] ?? "";
      if (!row.includes("|")) {
        index -= 1;
        break;
      }
      // Pad short rows, drop extra cells: the table element needs every column filled.
      rows.push(Array.from({ length: columns.length }, (_, at) => cells(row)[at] ?? ""));
    }
    flush();
    parts.push({ columns, rows });
  }
  flush();
  return parts;
}

/** Feishu's card markdown draws `backticks` literally, so inline code loses the ticks rather than
 *  showing them. Fenced blocks are left alone: those do render. */
export function stripInlineCode(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (line.trim().startsWith("```")) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(/`([^`\n]+)`/g, "$1");
    })
    .join("\n");
}

function tableElement(block: TableBlock): Record<string, unknown> {
  return {
    tag: "table",
    page_size: 10,
    row_height: "low",
    header_style: { text_align: "left", text_size: "normal", background_style: "grey", bold: true, lines: 1 },
    columns: block.columns.map((name, index) => ({
      name: `col_${index}`,
      display_name: name.length > 0 ? name : " ",
      data_type: "text",
      width: "auto",
      horizontal_align: "left",
    })),
    rows: block.rows.map((row) => Object.fromEntries(block.columns.map((_, index) => [`col_${index}`, row[index] ?? ""]))),
  };
}

// `---`, `***` and `___` on their own line: the card markdown has no rule either, so the line
// would arrive as three dashes.
const RULE_LINE = /^\s{0,3}([-*_])\s*(\1\s*){2,}$/;
// `## Title` — headings are not markdown to Feishu; a bold line reads the same at this size.
const HEADING_LINE = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;

/** One text chunk, split on rules, with headings turned into bold lines. */
function textBlockElements(chunk: string): Array<Record<string, unknown>> {
  const elements: Array<Record<string, unknown>> = [];
  let lines: string[] = [];
  const flush = (): void => {
    const content = lines.join("\n").trim();
    lines = [];
    // A markdown element stops at 3000 characters (11310); past that the client shows nothing, so
    // an answer written as one long paragraph has to arrive as several elements.
    if (content.length > 0) for (const piece of chunkMarkdown(content)) elements.push({ tag: "markdown", content: piece });
  };
  for (const line of chunk.split("\n")) {
    if (RULE_LINE.test(line)) {
      flush();
      elements.push({ tag: "hr" });
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    lines.push(heading === null ? line : `**${heading[1] ?? ""}**`);
  }
  flush();
  return elements;
}

export const MAX_MARKDOWN_CHARS = 3_000;

/**
 * Cuts a block of markdown into elements the card will actually show whole.
 *
 * The cut lands on a line boundary wherever one is near; a cross-cut code fence is closed at the
 * end of one element and reopened in the next, because an unterminated fence turns the rest of the
 * answer into code on the client. A single line longer than the cap has nothing to break on and is
 * cut mid-line.
 */
export function chunkMarkdown(content: string, max = MAX_MARKDOWN_CHARS): string[] {
  if (content.length <= max) return [content];
  const pieces: string[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  const carried = (): number => (fence === undefined ? 0 : fence.length + 1);
  const size = (): number => carried() + lines.reduce((sum, line) => sum + line.length + 1, 0);
  const cut = (): void => {
    if (lines.length === 0) return;
    pieces.push(fence === undefined ? lines.join("\n") : `${lines.join("\n")}\n\`\`\``);
    lines = fence === undefined ? [] : [fence];
  };
  const add = (line: string): void => {
    if (lines.length > 0 && size() + line.length + 1 > max) cut();
    lines.push(line);
    if (/^\s*```/.test(line)) fence = fence === undefined ? line : undefined;
  };
  for (const line of content.split("\n")) {
    if (line.length + carried() + 2 <= max) {
      add(line);
      continue;
    }
    const room = Math.max(200, max - carried() - 2);
    for (let index = 0; index < line.length; index += room) add(line.slice(index, index + room));
  }
  cut();
  return pieces.length > 0 ? pieces : [content];
}

/** Feishu 2.0 cards reject too many native table components; excess tables fall back to code blocks. */
export const MAX_CARD_TABLES = 5;

function tableAsCode(block: TableBlock): Record<string, unknown> {
  const header = `| ${block.columns.join(" | ")} |`;
  const sep = `| ${block.columns.map(() => "---").join(" | ")} |`;
  const body = block.rows.map((row) => `| ${row.join(" | ")} |`);
  return { tag: "markdown", content: ["```", header, sep, ...body, "```"].join("\n") };
}

/** An uploaded image, and the only thing the card will draw: `![alt](img_v2_…)`. */
const IMAGE_KEY = /^img_[A-Za-z0-9_-]+$/;

/** `[![alt](url)](href)` — a profile picture wrapped in its own link — to `[alt](href)`. */
const WRAPPED_IMAGE = /\[!\[([^\]]*)\]\(\s*([^)\s]*)\s*\)\]\(\s*([^)\s]+)\s*\)/g;
/** `![alt](url)`. The url stops at whitespace or `)` so a title suffix is left behind, not eaten. */
const IMAGE = /!\[([^\]]*)\]\(\s*([^)\s]*)\s*\)/g;

function linkLabel(alt: string, href: string): string {
  const label = alt.trim().length > 0 ? alt.trim() : "图片";
  return `[${label}](${href})`;
}

/**
 * A card draws an image only from an uploaded `image_key`; a markdown image pointing at a web URL
 * gets the *whole card* refused (200570 `card contains invalid image keys`), which is how a turn
 * whose tool printed a line like `[![Image 19](https://pbs.twimg.com/…)](https://x.com/…)` froze a
 * finished answer at 「处理中」 while the text itself had long since been rendered.
 *
 * So web images become links: a link the reader can click beats a card that never updates. Fenced
 * blocks are left alone — those are the tool's own output, and there the reader wants the text.
 */
export function demoteImages(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (line.trim().startsWith("```")) {
        fenced = !fenced;
        return line;
      }
      if (fenced || !line.includes("![")) return line;
      const wrapped = line.replace(WRAPPED_IMAGE, (whole, alt: string, url: string, href: string) =>
        IMAGE_KEY.test(url) ? whole : linkLabel(alt, href),
      );
      return wrapped.replace(IMAGE, (whole, alt: string, url: string) =>
        IMAGE_KEY.test(url) ? whole : linkLabel(alt, url),
      );
    })
    .join("\n");
}

/** The body of a card: prose as markdown, tables as tables (capped at MAX_CARD_TABLES), rules as rules.
 *  `tables: false` keeps every table as a fenced block — for places Feishu will not accept a `table`
 *  element, such as the body of a `collapsible_panel`. */
export function bodyElements(
  markdown: string,
  options: { tables?: boolean } = {},
): Array<Record<string, unknown>> {
  const safe = demoteImages(markdown);
  const elements: Array<Record<string, unknown>> = [];
  const inlineTables = options.tables !== false;
  let tables = 0;
  for (const part of splitTables(safe)) {
    if (typeof part === "string") {
      elements.push(...textBlockElements(part));
    } else if (inlineTables && tables < MAX_CARD_TABLES) {
      tables += 1;
      elements.push(tableElement(part));
    } else {
      elements.push(tableAsCode(part));
    }
  }
  return elements.length > 0 ? elements : [{ tag: "markdown", content: safe }];
}

const CALLOUT_MAX_CHARS = 800;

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
    if (buttons !== undefined && buttons.length > 0) {
      const inForm = cardExtras?.memo !== undefined;
      // Short action buttons (e.g. 允许 / 拒绝 / 继续) sit on one row; longer option labels
      // (such as ask_clarify choices) stack full-width so Feishu never truncates them to `...`.
      const stackVertically = !inForm && buttons.some((button) => button.label.length > 8);
      const makeButton = (button: CardButton, index: number, fill: boolean): Record<string, unknown> => ({
        tag: "button",
        text: { tag: "plain_text", content: button.label },
        type: button.type ?? "default",
        ...(fill ? { width: "fill" } : {}),
        ...(button.disabled ? { disabled: true } : {}),
        hover_tips: { tag: "plain_text", content: button.label },
        value: button.value,
        // A form refuses to render without a submit button, and only a submit carries the
        // typed text back — so both buttons in a note-box card submit; the value says which.
        ...(inForm ? { name: `${formKind(button.value)}_${index}`, form_action_type: "submit" } : {}),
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

/**
 * Splits an oversized answer into multiple card bodies so nothing is silently truncated at the end.
 * Keeps `card()` itself responsible for single-card budget safety.
 */
export function splitAnswerForCards(markdown: string, maxChunkBytes = 18_000): string[] {
  const byteLength = Buffer.byteLength(markdown, "utf8");
  if (byteLength <= maxChunkBytes || markdown.length === 0) return [markdown];
  const avgBytes = byteLength / markdown.length;
  const charBudget = Math.max(1_500, Math.floor(maxChunkBytes / Math.max(1, avgBytes)));
  const raw = chunkMarkdown(markdown, charBudget);
  if (raw.length <= 1) return raw;
  return raw.map((piece, index) =>
    index === 0 ? `${piece}\n\n_（1/${raw.length}，下文续）_` : `**（续 ${index + 1}/${raw.length}）**\n\n${piece}`,
  );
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
  value: Record<string, unknown>;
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
  const buttons = approvalAnswers(request).map((answer) => ({
    tag: "button",
    text: { tag: "plain_text", content: answer.label },
    // Every button is frozen once answered; the one that was used keeps its colour, so the settled
    // card still reads as 「this is what I picked」 instead of four identical grey rectangles.
    type: settled ? (answer.pick === picked ? answer.type : "default") : answer.type,
    ...(settled ? { disabled: true } : {}),
    value: answer.value,
  }));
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
        { tag: "markdown", content: "```\n" + request.summary.slice(0, 1200) + "\n```" },
      ]),
      { tag: "hr" },
      { tag: "markdown", content: verdict?.line ?? `${Math.round(request.timeoutMs / 1000)}s 内不选则视为拒绝`, text_size: "notation" },
      { tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns: buttons.map((button) => ({ tag: "column", width: "auto", elements: [button] })) },
    ]),
  };
}

/** `HH:MM` in the owner's timezone, for "started at" lines. */
export function clock(at: number): string {
  return new Date(at).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

/** "3m 12s" — duration as a human reads it. */
export function duration(ms: number): string {
  return spanText(ms);
}

export function clip(text: string): string {
  if (text.length <= MAX_CARD_CHARS) return text;
  const cut = text.slice(0, MAX_CARD_CHARS);
  // An unclosed fence would swallow the rest of the card as code.
  const fences = cut.split("\n").filter((line) => line.trim().startsWith("```")).length;
  return `${cut}${fences % 2 === 1 ? "\n```" : ""}\n\n…（已截断）`;
}



/**
 * The user's own line, one row, clipped: two cards side by side must be tellable apart.
 *
 * Cut on a word or a punctuation mark when one is near the limit. A hard cut lands mid-word often
 * enough to look broken — "看看 list conversationstates 接…" reads as damage, not as a title — and
 * Chinese has no spaces to cut on, so the punctuation carries it.
 */
const DIGEST_MAX = 28;
const DIGEST_BREAK = /[\s，。、；：,.;:!?！？)）】」”"'…]/;

export function digestOf(text: string, max = DIGEST_MAX): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  const floor = Math.floor(max * 0.6);
  for (let i = max; i >= floor; i -= 1) {
    if (!DIGEST_BREAK.test(oneLine.charAt(i - 1))) continue;
    const cut = oneLine.slice(0, i).trimEnd();
    // A line that is all break characters would clip to nothing; the hard cut is the fallback.
    if (cut.length >= floor) return `${cut}…`;
  }
  return `${oneLine.slice(0, max)}…`;
}


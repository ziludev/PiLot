import { config } from "../config.ts";
import { spanText } from "../core/activity.ts";
import { formatDecision } from "../core/decisions.ts";
import { skillOf, toolIcon } from "../runtime/steps.ts";
import type { TurnDetails } from "../core/details.ts";
import type { CardColor, CardHeader, CardHeaderIcon, CardHeaderTag } from "./card-types.ts";
import { bodyElements } from "./card-markdown.ts";

/**
 * The band a card wears while the turn runs. A patch replaces the whole card, so every live patch
 * has to carry it again — otherwise the header exists only until the first update 15s later.
 */
export const WORKING_HEADER: CardHeader = {
  template: "blue",
  title: "处理中",
  icon: { token: "time_outlined", color: "blue" },
};

export function stripLeadingEmoji(title: string): string {
  return title.replace(/^(?:✅|⚠️|❌|⏸️|⏹️|⏳|🗑️|🔁|🔴)\s*/u, "").trim() || title;
}

export const CARD_BRAND = "PiLot";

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

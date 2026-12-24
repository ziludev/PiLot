import { spanText } from "../core/activity.ts";

/** Markdown, table and image preprocessing shared by cards and detail panels. */

export const MAX_CARD_CHARS = 9_000;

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

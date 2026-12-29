import type { LiveSnapshot } from "../core/live.ts";
import { renderRunning, withIcons, type Trail } from "../runtime/steps.ts";
import { clip } from "./card-markdown.ts";
import type { Ledger } from "../extensions/ledger.ts";
import { stageLine, subAgentStagesSince } from "../core/activity.ts";

export function isWithdrawnError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 230011) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b230011\b|withdrawn/i.test(message);
}

/**
 * What a rejected patch costs the card: 230020 is Feishu saying "you are patching this one message
 * too often", and every attempt inside that window is rejected the same way.
 *
 * On 2026-12-11 23:34 a long turn patched its card through a whole minute of 230020 (51 rejected
 * patches, `feishu 230020: This operation triggers the frequency limit, ext=Update the single
 * messages too frequently`) and the reader watched a card that had stopped moving. A rejection is
 * the only signal that the pace is wrong, so it buys a quiet period instead of being retried on the
 * next 300 ms beat.
 */
export const PAINT_BACKOFF_MS = 5_000;

export function patchBackoffMs(error: unknown): number {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 230020) return PAINT_BACKOFF_MS;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b230020\b/.test(message) ? PAINT_BACKOFF_MS : 0;
}

/**
 * Patches to one message run one at a time, in the order they were asked for.
 *
 * The live card repaints on a timer and on every step, and the finished answer is a patch of its
 * own. Those are independent fetches, so they can reach Feishu out of order — and then a card that
 * finished keeps the working header and a half-written body, while the log says "final card
 * patched" because the answer's patch was accepted too, just earlier. Serialising per message makes
 * "the last patch wins" true rather than likely: the answer is queued behind any paint already in
 * flight, and nothing new is queued once the run has settled.
 */
export const patchQueues = new Map<string, Promise<unknown>>();

export function serializePatch<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = patchQueues.get(key) ?? Promise.resolve();
  // `then(task, task)`: one failed patch must not hold back the patch behind it.
  const next = previous.then(task, task);
  patchQueues.set(key, next);
  const release = (): void => {
    if (patchQueues.get(key) === next) patchQueues.delete(key);
  };
  next.then(release, release);
  return next;
}

/** What a card needs to say more than "处理中": whose turn it is. */
export const THINKING_TAIL = 280;

/**
 * How much of a thought fits on a card before it stops being a card.
 *
 * The newest end is the part worth keeping, but cut at a fixed offset it opened mid-sentence and
 * mid-markdown — a reader saw `◌ ...**, trigger 是 aichat 生成时带的…`. So: strip the emphasis the
 * card cannot render inline, then start on a sentence boundary.
 */
export function thinkingTail(flat: string): string {
  if (flat.length <= THINKING_TAIL) return flat;
  const window = flat.slice(flat.length - THINKING_TAIL);
  // Only a hard stop counts: a full stop here is as often a version number or an abbreviation.
  const boundary = /[。！？；!?;]\s*/.exec(window);
  if (boundary !== null && boundary.index < THINKING_TAIL / 3) {
    const rest = window.slice(boundary.index + boundary[0].length).trim();
    if (rest.length > THINKING_TAIL / 2) return `…${rest}`;
  }
  return `…${window.trim()}`;
}

/**
 * The model's thinking, flattened to one italic line.
 *
 * Thinking is the only part of a run that says *why*, and it is worth showing while the card is the
 * only thing on screen. It is not worth letting it win: a long reasoning block carries its own
 * headings and lists, and pasted raw it shoves the answer off the card. So: one line, the newest
 * end of it, and the same clip the answer text gets.
 */
export function thinkingLine(thinking: string | undefined): string {
  const flat = (thinking ?? "")
    .replace(/\s+/g, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[.\s]+/, "")
    .trim();
  if (flat.length === 0) return "";
  return `_💭 ${thinkingTail(flat)}_`;
}

/**
 * The live card's body: one line of the present, then the answer as it is being written.
 *
 * It used to carry five things at once — a quote of the message, up to five finished rounds, the
 * activity note, the thought and the streaming answer — which on a phone filled the screen without
 * saying what was happening *now*. The finished rounds are in the panel of the answer card; here
 * only the round that is running earns its line, and the subtitle counts the rest.
 *
 * Nothing finished is drawn: the card is the present tense of a run. Paragraphs said between rounds
 * used to accumulate here (up to three), and the same sentence then headed the card after its round
 * had already ended — a reader saw the work of a minute ago stacked above the one thing happening
 * now and could not tell which was which. The finished steps are in the panel of the answer card;
 * here only the round that is running earns its line.
 */
export function renderLive(live: LiveSnapshot, trail?: Trail, stages?: string[]): string {
  const body = live.text.trim();
  const steps = trail === undefined ? "" : renderRunning(trail, Date.now());
  const thought = thinkingLine(live.thinking);
  // Once there is a round on screen, the thought and the activity note are what the model did
  // *before* it: printing them above the round spends the card saying what the round already says.
  const showThought = thought.length > 0 && steps.length === 0;
  const activity =
    steps.length === 0 && live.activity !== undefined && live.activity.length > 0 ? `_${live.activity}_` : "";
  const parts: string[] = [];
  // A pipeline's stage is the biggest thing happening, so it goes above the tool round.
  if (stages !== undefined && stages.length > 0) parts.push(stages.join("\n"));
  if (steps.length > 0) parts.push(steps);
  else if (body.length === 0 && thought.length === 0 && live.tools.length > 0) parts.push(withIcons(live.tools.join(" · ")));
  if (activity.length > 0) parts.push(activity);
  // Thought sits directly above the answer: the order the model produced them in.
  if (showThought) parts.push(thought);
  if (body.length > 0) parts.push(clip(body));
  else if (thought.length === 0 && (steps.length > 0 || live.tools.length === 0)) parts.push("处理中…");
  return parts.join("\n\n");
}

export type StageProgress = { lines: string[]; progressTag?: string; progressBar?: string };

/** Compact Unicode progress bar for mobile-safe ledger stage tags (e.g. `██░░`). */
export function progressBar(done: number, total: number, width = 6): string {
  if (total <= 0) return "";
  const clamped = Math.max(0, Math.min(total, done));
  const filled = Math.round((clamped / total) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

/** Condenses the conversation ledger into mobile-safe stage lines and a short progress tag. */
export function formatLedgerStages(ledger: Ledger | undefined): StageProgress {
  const items = ledger?.items ?? [];
  if (items.length === 0) return { lines: [] };
  const total = items.length;
  const completed = items.filter((item) => item.done).length;
  const bar = progressBar(completed, total);
  const activeIndex = items.findIndex((item) => !item.done);
  if (activeIndex < 0) {
    return {
      lines: [`✅ 已完成 ${total}/${total}：${ledger?.title?.trim() || "全部阶段"}`],
      progressTag: `已完成 ${total}/${total}`,
      progressBar: bar,
    };
  }
  const active = items[activeIndex]!;
  const blocked = active.blocked?.trim() ?? "";
  const marker = blocked.length > 0 ? "⚠️" : "▸";
  const suffix = blocked.length > 0 ? `（阻塞：${blocked}）` : "";
  const lines = [`${marker} 阶段 ${activeIndex + 1}/${total}：${active.text}${suffix}`];
  const previous = activeIndex > 0 ? items[activeIndex - 1] : undefined;
  if (previous !== undefined && previous.done) lines.push(`✓ 阶段 ${activeIndex}/${total}：${previous.text}`);
  return { lines, progressTag: `阶段 ${activeIndex + 1}/${total}`, progressBar: bar };
}

/** Reads sub-agent stages plus the conversation ledger, throttled by the caller. */
export async function collectStageProgress(
  dbPath: string,
  convId: number,
  startedAt: number,
  now: number,
  readLedger: () => Promise<{ byConversation: Record<string, Ledger> } | undefined>,
): Promise<StageProgress> {
  const allAgents = subAgentStagesSince(dbPath, convId, startedAt);
  const agentLines = allAgents.filter((agent) => agent.state !== "pending").slice(-5).map((agent) => stageLine(agent, now));
  let ledgerPart: StageProgress = { lines: [] };
  try {
    const ledger = (await readLedger())?.byConversation[String(convId)];
    // Skip ledgers untouched since before this turn started so stale plans never stick to unrelated cards.
    if (ledger !== undefined && ledger.at >= startedAt) ledgerPart = formatLedgerStages(ledger);
  } catch (error: unknown) {
    // A card that cannot read the ledger still shows sub-agent stages.
    console.error("[feishu] could not read ledger for live card stages", error);
  }
  let progressTag = ledgerPart.progressTag;
  if (progressTag === undefined && allAgents.length > 0) {
    const done = allAgents.filter((agent) => agent.state === "done" || agent.state === "failed").length;
    progressTag = done >= allAgents.length ? `已完成 ${allAgents.length}/${allAgents.length}` : `阶段 ${done + 1}/${allAgents.length}`;
  }
  const lines = [...ledgerPart.lines, ...agentLines];
  return progressTag === undefined ? { lines } : { lines, progressTag };
}

export const FINAL_PATCH_BACKOFF = [500, 1_500, 4_000];

/**
 * How long to wait before patching the final card again, or `undefined` to give up.
 *
 * A frame lost mid-stream is redrawn a second later by the next one, but the final patch has no
 * follower: if it fails the card stays "thinking" for ever and the answer is only in the log. Most
 * such failures are the gateway being restarted underneath us, which takes seconds — worth waiting
 * out. A card Feishu itself refused ("This message is NOT a card", 230001) will be refused just as
 * firmly next time, so that path goes straight to the fallbacks.
 */
export function patchRetryDelay(attempt: number, error: unknown): number | undefined {
  const message = (error as Error)?.message ?? "";
  if (/^patch failed: \d/.test(message)) return undefined;
  return FINAL_PATCH_BACKOFF[attempt];
}


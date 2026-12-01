/**
 * The paragraphs a run says *between* tool rounds — "配置已生效，但日志仍显示空，我核对一下" — are
 * the reasoning someone scrolling a card back actually wants, and they used to vanish: the live
 * card's body is only the generation that is running, so the next round replaced the sentence that
 * led to it. The client keeps them in its transcript; a card keeps nothing it is not told to keep.
 *
 * So the card keeps the tail of them: one line each, at most `LIVE_NOTE_LIMIT`, and frozen above
 * the final answer so the card reads as one turn instead of an answer with its reasons missing.
 */

/** Enough to read the reasoning back; past three the card is a log again. */
export const LIVE_NOTE_LIMIT = 3;

/** One paragraph, one line. Longer than this and a phone shows one note instead of three. */
export const LIVE_NOTE_CHARS = 90;

/**
 * A paragraph flattened to a single card line.
 *
 * Fenced code is dropped rather than flattened: it is never a sentence, and half a code block on a
 * one-line note reads as a typo. Emphasis markers go for the same reason they go from thinking —
 * a clip that opens inside `**` looks like broken markdown, not like emphasis.
 */
export function liveNote(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\s+/g, " ")
    .replace(/\*\*|__|`/g, "")
    .trim();
  if (flat.length === 0) return "";
  if (flat.length <= LIVE_NOTE_CHARS) return flat;
  const cut = flat.slice(0, LIVE_NOTE_CHARS);
  // Half a sentence is worse than a whole one: stop on a full stop when there is one to stop on.
  const stop = Math.max(
    cut.lastIndexOf("。"),
    cut.lastIndexOf("；"),
    cut.lastIndexOf("！"),
    cut.lastIndexOf("？"),
    cut.lastIndexOf("; "),
  );
  const head = stop > LIVE_NOTE_CHARS / 2 ? cut.slice(0, stop + 1) : cut;
  return `${head.trim()}…`;
}

/**
 * The notes after one more snapshot.
 *
 * A generation *extends* its text; a new one *replaces* it. That replacement is the only moment a
 * finished paragraph is announced, and the only signal a snapshot carries for it — so the test is
 * "the new text is no longer an extension of the old one", not a clock or a turn count. A repeat is
 * dropped: the same words said again (a retried round) are not a second step.
 */
export function nextLiveNotes(notes: readonly string[], previous: string, current: string): string[] {
  if (previous.trim().length === 0) return notes.slice();
  if (current.startsWith(previous)) return notes.slice();
  const line = liveNote(previous);
  if (line.length === 0) return notes.slice();
  if (notes.includes(line)) return notes.slice();
  const next = [...notes, line];
  return next.length > LIVE_NOTE_LIMIT ? next.slice(next.length - LIVE_NOTE_LIMIT) : next;
}

/** The notes as card markdown: one muted line each, oldest first. */
export function renderLiveNotes(notes?: readonly string[]): string {
  if (notes === undefined || notes.length === 0) return "";
  return notes.map((note) => `_· ${note}_`).join("\n");
}

/** The final answer with its notes above it, or the answer alone when the run said nothing extra. */
export function withLiveNotes(notes: readonly string[] | undefined, markdown: string): string {
  const block = renderLiveNotes(notes);
  if (block.length === 0) return markdown;
  return `${block}\n\n${markdown}`;
}

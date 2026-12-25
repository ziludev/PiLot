import { defineDoc } from "@earendil-works/pi-durable";

/**
 * One remembered line, plus where it came from. The receipt matters: a fact the
 * window cannot trace is one the user has to take on faith, and the first thing
 * they want when a note is wrong is the conversation it was said in.
 * `chat:<id>` is the agent remembering mid-turn, `curator` the nightly pass,
 * `feishu` a memo typed into chat.
 */
export type Note = { at: string; text: string; source?: string; expires?: string };

const MS_PER_DAY = 86_400_000;

/** Parses relative durations (`7d`, `24h`) or dates (`YYYY-MM-DD` / ISO) into an ISO timestamp. */
export function parseExpires(raw: string | undefined, now = new Date()): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const rel = /^(\d+)([dh])$/i.exec(trimmed);
  if (rel) {
    const n = Number(rel[1]);
    const unitMs = rel[2]!.toLowerCase() === "d" ? MS_PER_DAY : 3_600_000;
    return new Date(now.getTime() + n * unitMs).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T23:59:59.999Z`);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

export function isNoteExpired(note: Note, nowMs = Date.now()): boolean {
  if (!note.expires) return false;
  const ms = Date.parse(note.expires);
  return !Number.isNaN(ms) && ms <= nowMs;
}

export function noteAgeTag(note: Note, nowMs = Date.now()): string {
  const createdMs = Date.parse(note.at);
  if (Number.isNaN(createdMs)) return "";
  const days = Math.floor((nowMs - createdMs) / MS_PER_DAY);
  return days >= 2 ? `（已记录 ${days} 天）` : "";
}

/** The receipt for a line the agent wrote while talking in this conversation. */
export function chatSource(conversationId: number): string {
  return `chat:${conversationId}`;
}

/** Notes that belong to one chat. */
export const ChatMemory = defineDoc<{ notes: Note[] }>({
  kind: "app.memory",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ notes: [] }),
  checkpointWhen: () => false,
});

/**
 * Notes that follow the owner everywhere. Session scope so every chat shares them:
 * "我偏好先给结论" should not have to be repeated per conversation.
 */
export const GlobalMemory = defineDoc<{ notes: Note[] }>({
  kind: "app.global-memory",
  version: 1,
  scope: "session",
  initial: () => ({ notes: [] }),
  checkpointWhen: () => false,
});

/**
 * Project/environment notes: real knowledge, but noise in every prompt. Kept out of
 * the injected sections and reachable through `recall` instead.
 */
export const WorkMemory = defineDoc<{ notes: Note[] }>({
  kind: "app.work-memory",
  version: 1,
  scope: "session",
  initial: () => ({ notes: [] }),
  checkpointWhen: () => false,
});

/**
 * Deleted notes stay dead: transcripts still contain the text, so a curator or a
 * model could otherwise resurrect something the owner removed on purpose.
 */
export const MemoryTombstones = defineDoc<{ texts: string[] }>({
  kind: "app.memory-tombstones",
  version: 1,
  scope: "session",
  initial: () => ({ texts: [] }),
  checkpointWhen: () => false,
});

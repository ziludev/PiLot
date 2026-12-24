import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { defineExtension, hook, GenerationTask } from "@earendil-works/pi-durable";

import { config } from "../config.ts";
import { log } from "../log.ts";
import { idNumber } from "../ids.ts";

/**
 * A refusal that is only ever seen once teaches nothing: the next turn, or the next session, asks
 * for the same thing and gets the same "no". Every guard that blocks a call writes one line here,
 * deduplicated, and the line is handed back to the model on its next request — so a "no" becomes a
 * rule instead of a round trip.
 *
 * Not every guard belongs here. A refusal about *this* call (owner-only, approval declined) is a
 * rule about a class of call; a refusal about the shape of the request (twelve single reads in a
 * row) is about how to ask, and batching already carries that in the result.
 */

export type RuleInput = { reason: string; detail?: string; source?: string };
export type RuleEntry = { at: number; text: string };

/** Newest rules kept; older ones are dropped rather than growing the prompt forever. */
const KEEP = 100;
const LINE = /^- \[(\d{4}-\d{2}-\d{2})\] (.+)$/;

export function rulesPath(): string {
  return join(dirname(config.dbPath), "rules.md");
}

function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** Key used to spot a repeat: the sentence, not the date it was written on. */
function keyOf(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function parse(text: string): RuleEntry[] {
  const entries: RuleEntry[] = [];
  for (const line of text.split("\n")) {
    const match = LINE.exec(line.trim());
    if (match === null) continue;
    const at = Date.parse(`${match[1]}T00:00:00Z`);
    entries.push({ at: Number.isNaN(at) ? 0 : at, text: match[2] ?? "" });
  }
  return entries;
}

function render(entries: RuleEntry[]): string {
  return entries.map((entry) => `- [${day(entry.at)}] ${entry.text}`).join("\n");
}

export function readRulesSync(path = rulesPath()): RuleEntry[] {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function write(path: string, entries: RuleEntry[]): void {
  const body = entries.length === 0 ? "" : `${render(entries)}\n`;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Append one rule, unless the same sentence is already there. Returns whether it was new, so a
 * caller can tell "recorded" from "already known" without reading the file.
 */
export function appendRule(input: RuleInput, path = rulesPath(), now = Date.now()): { added: boolean; text: string } {
  const detail = (input.detail ?? "").trim();
  const text = detail.length === 0 ? input.reason.trim() : `${input.reason.trim()}：${detail}`;
  const entries = readRulesSync(path);
  if (entries.some((entry) => keyOf(entry.text) === keyOf(text))) return { added: false, text };

  const next = [...entries, { at: now, text }].slice(-KEEP);
  try {
    write(path, next);
  } catch (error) {
    log("rules", "could not write the rule file", { path, error: String(error) });
    return { added: false, text };
  }
  log("rules", "recorded a rule from a refusal", { path, text });
  return { added: true, text };
}

/** What one conversation has already been told, so a rule is handed over once, not on every request. */
const told = new Map<number, number>();

export function ruleReminder(conversationId: number, entries = readRulesSync(), limit = 5): string | undefined {
  if (entries.length === 0) return undefined;
  const newest = entries[entries.length - 1];
  if (newest === undefined || newest.at <= (told.get(conversationId) ?? 0)) return undefined;
  told.set(conversationId, newest.at);
  const lines = entries.slice(-limit).map((entry) => `- [${day(entry.at)}] ${entry.text}`);
  return (
    "（自动提示，不是 alex 说的）之前被守卫拦下过这些操作，已经记成规则；同一类请求先照规则做，别再原样试一遍：\n" +
    lines.join("\n")
  );
}

/** Tests and restarts both need this to be forgettable. */
export function forgetRules(conversationId?: number): void {
  if (conversationId === undefined) told.clear();
  else told.delete(conversationId);
}

export const rulesExtension = defineExtension({
  name: "rules",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: (request, api) => {
        const text = ruleReminder(idNumber(api.conversationId));
        if (text === undefined) return undefined;
        // Trailing user message for the same reason batching uses one: the cached prefix stays put.
        return { messages: [...request.messages, { role: "user" as const, content: text, timestamp: Date.now() }] };
      },
    }),
  ],
});

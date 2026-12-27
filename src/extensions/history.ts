import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, num, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";

import { textOfEntry } from "../runtime/curator.ts";
import { HandoffDoc } from "./handoff.ts";
import type { ExtensionHost } from "../runtime-types.ts";
import { logError } from "../log.ts";
import { idNumber, toConversationId } from "../ids.ts";

/**
 * Reading a chat's own past instead of carrying it.
 *
 * Everything said in a chat is still in the transcript after a page turns or a compaction runs;
 * what the model loses is the ability to look. Without this, the only remedy is a longer context —
 * which is what compaction and page turns exist to avoid. So the history is a thing to search: pick
 * the words, get the lines, with the page they came from.
 */

/** Pages walked back at most: eight page turns is far more than one chat's worth of history needs. */
export const MAX_PAGES = 8;

/** Entries read per page, newest first. */
export const MAX_ENTRIES = 200;

/** Where each page came from: the chain a chat's transcript forms across page turns. */
export function pageChain(byConversation: Record<string, { from?: number }> | undefined, start: number): number[] {
  const chain: number[] = [];
  let at: number | undefined = start;
  while (at !== undefined && chain.length < MAX_PAGES && !chain.includes(at)) {
    chain.push(at);
    const from: unknown = byConversation?.[String(at)]?.from;
    at = typeof from === "number" ? from : undefined;
  }
  return chain;
}

/** Case- and space-insensitive, because a person remembers the words and not the punctuation. */
export function matches(text: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return text.toLowerCase().includes(needle);
}

/** One line per match: which page, who said it, how long ago, and the words around the query. */
export function formatHit(page: number, text: string, at: number | undefined, query: string, now: number = Date.now()): string {
  const ago = at === undefined ? "" : `${String(Math.max(0, Math.round((now - at) / 60_000)))} 分钟前`;
  const squeezed = text.replace(/\s+/g, " ").trim();
  const needle = query.trim().toLowerCase();
  const body =
    needle === ""
      ? squeezed.slice(0, 160)
      : (() => {
          const at_ = squeezed.toLowerCase().indexOf(needle);
          if (at_ < 0) return squeezed.slice(0, 160);
          const start = Math.max(0, at_ - 60);
          return `${start > 0 ? "…" : ""}${squeezed.slice(start, start + 200)}`;
        })();
  return `[#${String(page)}${ago === "" ? "" : ` ${ago}`}] ${body}`;
}

function createHistoryTool(host: Pick<ExtensionHost, "getHarness" | "getSessionContext">) {
  return defineTool({
    name: "history",
    deferred: true,
    description:
      "查这个会话（含翻页前的旧页）过去说过什么。上下文里没有的细节——某个 id、某条结论、谁在什么时候说的——用它取，别靠猜，也别要求用户重贴。query 留空则列出最近的消息。",
    parameters: obj({
      query: opt(str({ description: "要找的词或短语（不区分大小写）；留空 = 最近的消息" })),
      limit: opt(num({ description: "最多返回多少条，默认 20，上限 60" })),
    }),
    replay: "safe",
    execute: async (args, api, context: Context) => {
      const harness = host.getHarness();
      const session = host.getSessionContext() ?? context;
      if (harness === undefined) return { output: [{ type: "text" as const, text: "运行时还没就绪，稍后再试" }] };
      const limit = Math.max(1, Math.min(args.limit ?? 20, 60));
      const query = args.query ?? "";
      const start = idNumber(api.conversationId);
      const doc = await harness.snapshot(HandoffDoc, session).catch(() => undefined);
      const chain = pageChain(doc?.byConversation, start);
      const lines: string[] = [];
      for (const page of chain) {
        if (lines.length >= limit) break;
        const conversation = await harness.conversation(toConversationId(page), session).catch(() => undefined);
        if (conversation === undefined) continue;
        const entries = await conversation
          .entries({ order: "descending" }, MAX_ENTRIES, undefined, session)
          .catch((error: unknown) => {
            logError("history", "could not read a page", error);
            return undefined;
          });
        if (entries === undefined) continue;
        for (const entry of entries.items) {
          const text = textOfEntry(entry.model);
          if (text === "" || !matches(text, query)) continue;
          const messages = Array.isArray(entry.model) ? (entry.model as Array<Record<string, unknown>>) : [];
          const at = messages.map((message) => message["timestamp"]).find((value) => typeof value === "number") as
            | number
            | undefined;
          lines.push(formatHit(page, text, at, query));
          if (lines.length >= limit) break;
        }
      }
      return {
        output: [
          {
            type: "text" as const,
            text:
              lines.length === 0
                ? `没有找到${query.trim() === "" ? "消息" : `「${query.trim()}」`}：这个会话${chain.length > 1 ? `（含 ${String(chain.length - 1)} 个旧页）` : ""}里没有。`
                : `${String(lines.length)} 条，最新的在前（页号 #<会话id>）：\n${lines.join("\n")}`,
          },
        ],
      };
    },
  });
}

export function createHistoryExtension(host: Pick<ExtensionHost, "getHarness" | "getSessionContext">) {
  return defineExtension({ name: "history", tools: [createHistoryTool(host)] });
}

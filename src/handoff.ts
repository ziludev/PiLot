import { defineDoc, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";

/**
 * Turning the page.
 *
 * Compaction is what happens when a conversation is already too big: a model reads the whole
 * transcript and writes a summary, and what survives is whatever that model judged worth keeping.
 * The person who did the work knows better, and knows it before the transcript is too big — so the
 * page turn is the primary path and compaction the fallback: write down where this went, what is
 * left, and what the next page needs to know, then start a page whose context is one note.
 *
 * The note is the whole handoff, so it is rendered into every request of the new page until the next
 * turn rewrites it; the old page stays readable as history.
 */

export type Handoff = {
  /** What the next page needs: what is done, what is next, where things are. */
  text: string;
  at: number;
  /** Set by the tool, cleared by whoever performs the turn: the request and the act are apart. */
  requested?: boolean;
  /** The page this note was written from, for the transcript note in the old one. */
  from?: number;
};

const MAX_TEXT = 2_000;

/** A note this short says nothing about where the work is; a note this long is the transcript again. */
export const MIN_TEXT = 40;

export const HandoffDoc = defineDoc<{ byConversation: Record<string, Handoff> }>({
  kind: "app.handoff",
  version: 1,
  scope: "session",
  initial: () => ({ byConversation: {} }),
  checkpointWhen: () => false,
});

/** Why a note was refused, or nothing when it will do. */
export function checkNote(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length < MIN_TEXT) return `笔记太短（${String(trimmed.length)} 字）：写清做完什么、下一步、关键位置，至少 ${String(MIN_TEXT)} 字。`;
  return undefined;
}

/** The block a page's requests carry: the note, and the one thing it must not do. */
export function renderHandoff(handoff: Handoff, page?: number): string {
  const when = new Date(handoff.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const from = handoff.from === undefined ? "" : `（第 ${String(page ?? 1)} 页之后，来自会话 #${String(handoff.from)}）`;
  return [
    `上一页交接笔记${from}，${when}：`,
    handoff.text.trim(),
    "这段是别人替你记的，不是你看到的对话：接着做，别重来一遍。",
  ].join("\n");
}

const turnPage = defineTool({
  name: "turn_page",
  description:
    "翻页：把「做到哪、还剩什么、关键位置」写成一条交接笔记，然后开一张干净的新页接着做。上下文长了、或一段活刚干完，就用它——比等 compaction 强，笔记是你自己写的。调用后本轮照常收尾，新页在下一轮生效。",
  parameters: obj({
    note: str({
      description: "交接笔记：做完什么、下一步是什么、相关文件/分支/工单号在哪。下一轮只看得到这一段。",
    }),
  }),
  replay: "safe",
  execute: async (args, api, context: Context) => {
    const text = (args.note ?? "").trim().slice(0, MAX_TEXT);
    const problem = checkNote(text);
    if (problem !== undefined) return { output: [{ type: "text" as const, text: problem }] };
    const id = String(api.conversationId);
    await api.commit(async (tx) => {
      const doc = await tx.doc(HandoffDoc);
      doc.byConversation[id] = { text, at: Date.now(), requested: true };
    }, context);
    return {
      output: [
        {
          type: "text" as const,
          text: `已记下交接笔记（${String(text.length)} 字），本轮结束后翻页。现在把这一轮收尾：该回复的回复，该报的报。`,
        },
      ],
    };
  },
});

/** One block while this page was opened with a note, nothing before the first turn. */
const handoffSection = section("handoff", async (input, context) => {
  const doc = await input.read.snapshot(HandoffDoc, context).catch(() => undefined);
  const handoff = doc?.byConversation[String(input.conversationId)];
  return handoff === undefined ? "" : renderHandoff(handoff);
});

export const HANDOFF_TOOLS = [turnPage];

export const handoffExtension = defineExtension({
  name: "handoff",
  tools: HANDOFF_TOOLS,
  sections: [handoffSection],
});

/** The page turn a finished turn asked for, if it asked for one. */
export function takeRequest(doc: { byConversation: Record<string, Handoff> } | undefined, conversationId: number): Handoff | undefined {
  const handoff = doc?.byConversation[String(conversationId)];
  return handoff?.requested === true ? handoff : undefined;
}

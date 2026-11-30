import { defineDoc, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";

/**
 * The ordered checklist of a task, in the conversation's own storage. A long job (five items, several
 * turns, one compaction in the middle) loses the order it was planned in: the summary keeps what was
 * done, not what is next. The ledger holds what is next — the model reads one line every request and
 * ticks items off as it finishes them.
 */

export type LedgerItem = { text: string; done: boolean; blocked?: string };

export type Ledger = { title: string; items: LedgerItem[]; at: number };

/** A checklist longer than this is several tasks; the section would crowd out the work. */
export const MAX_ITEMS = 40;

/** One item is a line in the section, not a paragraph. */
const MAX_TEXT = 200;

export const LedgerDoc = defineDoc<{ byConversation: Record<string, Ledger> }>({
  kind: "app.ledger",
  version: 1,
  scope: "session",
  initial: () => ({ byConversation: {} }),
  checkpointWhen: () => false,
});

/** Bullets, numbering and empty checkboxes are how the model drafts a plan; none of them is the item. */
export function parsePlan(text: string): string[] {
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
        .replace(/^\[[ xX]\]\s*/, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
    .map((line) => line.slice(0, MAX_TEXT))
    .slice(0, MAX_ITEMS);
}

/** The item the work is on: the first one not done; `items.length` when everything is. */
export function currentIndex(ledger: Ledger): number {
  const index = ledger.items.findIndex((item) => !item.done);
  return index === -1 ? ledger.items.length : index;
}

export type TickResult =
  | { ok: true; ledger: Ledger; message: string }
  | { ok: false; message: string };

/**
 * Mark one item done, or blocked with the reason. Blocked is not done: the item stays current, so the
 * next request still sees it — a `[!]` the model can come back to instead of a silent skip.
 */
export function tick(
  ledger: Ledger,
  input: { index?: number; state?: "done" | "blocked"; note?: string },
  now = Date.now(),
): TickResult {
  const total = ledger.items.length;
  const wanted = input.index ?? currentIndex(ledger) + 1;
  const item = Number.isInteger(wanted) ? ledger.items[wanted - 1] : undefined;
  if (item === undefined || wanted < 1) {
    return {
      ok: false,
      message: total === 0 ? "台账是空的，先 plan 拆清单。" : `没有第 ${String(wanted)} 项：台账共 ${String(total)} 项。`,
    };
  }
  const blocked = input.state === "blocked";
  const note = input.note?.trim() ?? "";
  const items = ledger.items.map((old, position) => {
    if (position !== wanted - 1) return old;
    if (!blocked) return { text: old.text, done: true };
    return { text: old.text, done: false, blocked: note === "" ? (old.blocked ?? "卡住，没写原因") : note };
  });
  const next: Ledger = { ...ledger, items, at: now };
  const done = items.filter((entry) => entry.done).length;
  const head = blocked
    ? `第 ${String(wanted)} 项标为卡住（${note === "" ? "没写原因" : note}），不算完成。`
    : `第 ${String(wanted)} 项已完成。`;
  const index = currentIndex(next);
  const rest =
    index === total
      ? `${String(total)} 项全部完成。`
      : `剩 ${String(total - done)} 项。下一项（第 ${String(index + 1)}/${String(total)}）：${items[index]?.text ?? ""}`;
  return { ok: true, ledger: next, message: `${head}${rest}` };
}

/** What the system prompt shows: where the work is, never the whole list. */
export function renderLedger(ledger: Ledger): string {
  const total = ledger.items.length;
  const index = currentIndex(ledger);
  if (total === 0) return "";
  if (index === total) return `任务台账「${ledger.title}」：${String(total)} 项全部完成。`;
  const item = ledger.items[index];
  if (item === undefined) return "";
  const done = ledger.items.filter((entry) => entry.done).length;
  const blocked = item.blocked === undefined ? "" : `（卡住：${item.blocked}）`;
  return [
    `任务台账「${ledger.title}」：第 ${String(index + 1)}/${String(total)} 项（已完成 ${String(done)}）：${item.text}${blocked}。`,
    "按清单顺序逐条做，做完一条用 tick 勾掉，不跳项；整份做完才说完成。",
  ].join("\n");
}

const plan = defineTool({
  name: "plan",
  description:
    "把这次任务拆成有序清单，存成本会话的台账：之后每次请求开头都会显示「第几项/共几项」，你按顺序逐条做，做完一条用 tick 勾掉。多步任务（三步以上、要跨好几轮）开工前先调用它。再调一次会整份替换。",
  parameters: obj({
    title: str({ description: "清单的名字，一句话，比如「修 batching 计数」" }),
    items: str({ description: "一项一行；可以带 - / 1. / [ ] 前缀，会被去掉" }),
  }),
  replay: "safe",
  execute: async (args, api, context: Context) => {
    const items = parsePlan(args.items).map((text) => ({ text, done: false }));
    if (items.length === 0) {
      return { output: [{ type: "text" as const, text: "清单是空的：items 里每行一项。" }] };
    }
    const title = args.title.trim().slice(0, 60) || "任务";
    const ledger: Ledger = { title, items, at: Date.now() };
    await api.commit(async (tx) => {
      const doc = await tx.doc(LedgerDoc);
      doc.byConversation[String(api.conversationId)] = ledger;
    }, context);
    const clipped = items.length === MAX_ITEMS ? `（上限 ${String(MAX_ITEMS)} 项，多的没记）` : "";
    return {
      output: [
        {
          type: "text" as const,
          text: `已建台账「${title}」：${String(items.length)} 项${clipped}。第 1 项：${items[0]?.text ?? ""}`,
        },
      ],
    };
  },
});

const tickTool = defineTool({
  name: "tick",
  description:
    "勾掉台账里的一项（默认勾当前第一项未完成）。返回还剩几项、下一项是什么。哪一项真做不了就用 state=\"blocked\" 加 note 写清楚卡在哪——卡住不算完成，下一轮还会提示这一项。",
  parameters: obj({
    index: opt(num({ description: "第几项（从 1 起）。省略 = 当前第一项未完成" })),
    state: opt(str({ description: 'done（默认）或 blocked' })),
    note: opt(str({ description: "blocked 时一句话写清卡在哪" })),
  }),
  replay: "safe",
  execute: async (args, api, context: Context) => {
    const doc = await api.snapshot(LedgerDoc, context).catch(() => undefined);
    const ledger = doc?.byConversation[String(api.conversationId)];
    if (ledger === undefined) {
      return { output: [{ type: "text" as const, text: "还没有台账：先 plan 拆清单。" }] };
    }
    const result = tick(ledger, {
      ...(args.index === undefined ? {} : { index: args.index }),
      state: args.state === "blocked" ? "blocked" : "done",
      ...(args.note === undefined ? {} : { note: args.note }),
    });
    if (!result.ok) return { output: [{ type: "text" as const, text: result.message }] };
    await api.commit(async (tx) => {
      const changed = await tx.doc(LedgerDoc);
      changed.byConversation[String(api.conversationId)] = result.ledger;
    }, context);
    return { output: [{ type: "text" as const, text: result.message }] };
  },
});

/** One line while a ledger is open, nothing once it is finished or never started. */
const ledgerSection = section("ledger", async (input, context) => {
  const doc = await input.read.snapshot(LedgerDoc, context).catch(() => undefined);
  const ledger = doc?.byConversation[String(input.conversationId)];
  if (ledger === undefined) return "";
  const index = currentIndex(ledger);
  return index === ledger.items.length ? "" : renderLedger(ledger);
});

export const LEDGER_TOOLS = [plan, tickTool];

export const ledgerExtension = defineExtension({
  name: "ledger",
  tools: LEDGER_TOOLS,
  sections: [ledgerSection],
});

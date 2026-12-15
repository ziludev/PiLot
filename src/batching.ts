import { defineExtension, hook, GenerationTask, LiveDoc, ToolTask } from "@earendil-works/pi-durable";
import { PROGRESS_TOOLS } from "./stall.ts";
import { log } from "./log.ts";
import { onTurnFinally } from "./turn-lifecycle.ts";

/**
 * Six reads in a row, each in its own request: the file for the config, then the log for the error,
 * then the table for the id. None of them needed the answer to the one before it — they were asked
 * one at a time because that is how the turn started, not because they depend on each other.
 *
 * A tool schema cannot make a model batch its calls. A line on the result it is about to read can:
 * it lands next to the output the model reacts to, at the moment the next request is being built.
 *
 * Six is past a genuine read-then-decide (read the file, then read what it imports) and short
 * enough that a long question still gets told twice.
 *
 * The result line alone was not enough: by 11-28 it still fired ~150 times a day and the count had
 * not moved in a week. What a result can carry is a sentence, and a sentence read once is easy to
 * drop. So the same number now also goes into the request itself — right before the model picks its
 * next calls, every request, for as long as the streak lasts — and past `READ_BLOCK` the next
 * single read is refused rather than merely discouraged.
 */
export const READ_RUN = 6;

/** Past this many single reads the next one is refused, not just flagged. */
export const READ_BLOCK = 12;

/** Refusals per streak: enough to interrupt the habit, not enough to livelock a real chain. */
export const BLOCK_LIMIT = 2;

/** A pause this long between two calls is a new run, not the same streak. */
const STALE_MS = 10 * 60_000;

type Streak = { reads: number; at: number; refusals: number; refusedThisRound: boolean };

const streaks = new Map<number, Streak>();

function streakOf(conversationId: number, now: number): Streak {
  const previous = streaks.get(conversationId);
  if (previous === undefined || now - previous.at > STALE_MS) {
    const fresh: Streak = { reads: 0, at: now, refusals: 0, refusedThisRound: false };
    streaks.set(conversationId, fresh);
    return fresh;
  }
  previous.at = now;
  return previous;
}

/**
 * What the round that just ended looked like, which is the only honest signal of compliance: two
 * calls in one request is the behaviour this guard exists to produce, so it ends the streak and
 * nothing is refused next round no matter how many points the streak had reached.
 *
 * This used to keep a `lastRound` size and skip the refusal when it was two or more. That field was
 * never assigned, so the branch never ran, and it could not have: resetting the count here already
 * drops `reads` under `READ_BLOCK`, which is the check that comes first. The remembered size was a
 * second copy of the same fact, so it is gone rather than wired up.
 */
export function noteRound(conversationId: number, calls: number, now = Date.now()): void {
  const streak = streakOf(conversationId, now);
  streak.refusedThisRound = false;
  if (calls >= 2) {
    streak.reads = 0;
    streak.refusals = 0;
  }
}

/**
 * Count one call and return how many reads in a row it is. A progress tool ends the streak, and the
 * refusal budget with it — a turn that has started writing is a different kind of turn.
 */
export function noteReadCall(conversationId: number, tool: string, now = Date.now()): number {
  const streak = streakOf(conversationId, now);
  if (PROGRESS_TOOLS.has(tool)) {
    streak.reads = 0;
    streak.refusals = 0;
    return 0;
  }
  streak.reads += 1;
  return streak.reads;
}
/** The streak as it stands, without counting a call or moving its clock. */
export function serialReads(conversationId: number, now = Date.now()): number {
  const streak = streaks.get(conversationId);
  if (streak === undefined || now - streak.at > STALE_MS) return 0;
  return streak.reads;
}

/**
 * Count one call the way the streak means it, which is by round rather than by call: a request that
 * carried several calls is the behaviour this guard exists to produce, so it is read as compliance
 * and counts as nothing. Only a round of one call extends the streak. Counting calls instead made a
 * single request of six parallel reads look like six serial ones, and said so out loud.
 *
 * `round` undefined means the size could not be read; the call is then counted the old way, because
 * a guard that cannot see the round is still right more often counting than dropping the streak.
 */
export function noteCall(conversationId: number, tool: string, round: number | undefined, now = Date.now()): number {
  if (round !== undefined && round > 1) {
    noteRound(conversationId, round, now);
    return 0;
  }
  return noteReadCall(conversationId, tool, now);
}

/**
 * Ask the question that a refusal has to answer: is *this* call one more single read in a long
 * streak? Returns the reason to block with, or undefined to let the call run.
 */
export function blockSerialRead(conversationId: number, tool: string, now = Date.now()): string | undefined {
  if (PROGRESS_TOOLS.has(tool)) return undefined;
  const streak = streaks.get(conversationId);
  if (streak === undefined || now - streak.at > STALE_MS) return undefined;
  if (streak.reads < READ_BLOCK) return undefined;
  // A guard cannot see the calls of the round it is in yet, so a refusal may cost the first call of
  // a batch the model would have sent anyway. Nothing records the size of the round that just ended
  // any more (see noteRound): a batch already zeroes the count this check reads, so the only thing
  // left to bound here is the budget -- twice per streak, then let it run.
  if (streak.refusedThisRound) return undefined;
  if (streak.refusals >= BLOCK_LIMIT) return undefined;
  streak.refusals += 1;
  streak.refusedThisRound = true;
  return blockReason(streak.reads);
}

export function forgetReads(conversationId: number): void {
  streaks.delete(conversationId);
}

onTurnFinally((conversationId) => forgetReads(conversationId));

/** The line appended to the result the model is about to read. */
export function batchingHint(reads = READ_RUN): string {
  return (
    `\n\n（自动提醒，不是 alex 说的）刚才 ${reads} 次只读调用是一条一条发的。` +
    "**现在**就把这一轮剩下的只读查询合成一个请求一起发：同一条消息里放多个工具调用，别一条条等结果。" +
    "查文件用 read、搜代码用 project_search（一次给 200 条），比反复 grep 快。" +
    "只有前一条的答案决定了下一条该查什么，才保持一条条来——除此之外都是白等。"
  );
}

/**
 * The state as the next request should see it. This travels with the request instead of the history:
 * it is true of *this* moment — how long the streak is, what the next request must do — and a stale
 * copy in the transcript only teaches the model that the number is decorative.
 */
export function serialReminder(reads: number): string | undefined {
  if (reads < READ_RUN) return undefined;
  const hard =
    reads < READ_BLOCK
      ? `再攒到 ${READ_BLOCK} 次，下一条单发只读就会被拒绝执行。`
      : "从第 12 次起单发只读会被拒绝执行，别等到那一步。";
  return (
    `（自动提醒，不是 alex 说的）本会话这一串已经连续 ${reads} 次「一次只发一个只读调用」，` +
    "每一次都多花了 4~5 秒模型往返和一次完整上下文。\n" +
    "下一个请求里，把所有不依赖彼此结果的查询放进**同一条消息**一起发：多个 read / project_search / " +
    "logs_query / db_query / bash 调用并列，或一条 bash 读完一批、一次 project_search 给足条数。\n" +
    `只有前一条的答案决定了下一条该查什么时，才保持一条条来。${hard}`
  );
}

function blockReason(reads: number): string {
  return (
    `没执行：本会话已连续 ${reads} 次单条只读（一次只发一个调用）。` +
    "把接下来所有不依赖彼此结果的查询放进同一个请求一起发——多个工具调用并列、一次 project_search 给足条数、" +
    "或一条 bash 读一批文件——然后连这次要读的也一起带上。\n" +
    "如果这一条确实必须看上一条的结果才能决定，那就先说明为什么，再单发。"
  );
}

/** A refusal is not a read: counting it would let the guard's own block extend the streak. */
function isBlocked(result: { diagnostics?: readonly { code?: string }[] }): boolean {
  return result.diagnostics?.some((diagnostic) => diagnostic.code === "blocked") === true;
}

export const batchingExtension = defineExtension({
  name: "batching",
  tasks: [],
  hooks: [
    hook(ToolTask, {
      beforeTool: (call, api) => {
        const conversationId = api.conversationId as unknown as number;
        const reason = blockSerialRead(conversationId, call.name);
        if (reason === undefined) return undefined;
        log("batching", "refused a single read after a long serial run", {
          tool: call.name,
          reads: serialReads(conversationId),
        });
        return { block: reason };
      },
      afterTool: async (call, result, api, context) => {
        const conversationId = api.conversationId as unknown as number;
        if (isBlocked(result)) return undefined;
        // The round's slots are still live while its calls settle: their count is how many calls the
        // request carried, which is the difference between one read after another and one of several.
        const live = await api.snapshot(LiveDoc, api.conversationId, context).catch(() => undefined);
        const reads = noteCall(conversationId, call.name, live?.tools?.length);
        if (reads !== READ_RUN) return undefined;
        log("batching", "suggested sending independent reads together", { tool: call.name, reads });
        return {
          ...result,
          output: [...(result.output ?? []), { type: "text", text: batchingHint(reads) }],
        };
      },
    }),
    hook(GenerationTask, {
      beforeRequest: (request, api) => {
        const text = serialReminder(serialReads(api.conversationId as unknown as number));
        if (text === undefined) return undefined;
        // A trailing user message, not an edit of the system prompt: the prefix stays byte-identical
        // so the prompt cache still hits, and the note sits after the last result the model read.
        return { messages: [...request.messages, { role: "user" as const, content: text, timestamp: Date.now() }] };
      },
      afterTools: (_assistant, results, api) => {
        noteRound(api.conversationId as unknown as number, results.length);
        return undefined;
      },
    }),
  ],
});

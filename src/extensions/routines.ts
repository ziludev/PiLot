import { defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { conversationForSurface, notify, startTurn, surfaceForConversation } from "../core/channel.ts";
import { recordSpend, spentSoFar } from "../core/spend.ts";
import { log, logError } from "../log.ts";
import type { ExtensionHost } from "../runtime-types.ts";
import { settle } from "../core/settle.ts";
import { readWatch, summarizeWatch, watchChangeNote } from "../core/watch.ts";

/**
 * A routine is a reminder that comes back. Everything a routine needs already existed once the
 * reminder did — a durable task that sleeps with a stored deadline — so this is the same shape with
 * two differences: it never settles, and what it does when it wakes is start a *turn* in the chat
 * instead of dropping one line into it. A reminder says something; a routine works.
 *
 * The reason to keep it in the ledger rather than in `launchd` is the same reason the queue is
 * durable: a routine that fires at 09:00 while the machine is asleep must still fire, once, when it
 * wakes up — and `sleepUntil` on a past deadline does exactly that.
 */

const DAY = 86_400_000;
const MIN_EVERY = 5 * 60_000;
/** A start that throws is retried once, a little later; the key keeps it from running twice. */
const START_ATTEMPTS = 2;
const START_RETRY_MS = 10 * 60_000;
const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAY_CN: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

export type Schedule =
  | { kind: "daily"; at: number }
  | { kind: "weekdays"; at: number }
  | { kind: "weekly"; weekday: number; at: number }
  | { kind: "every"; everyMs: number };

/** Minutes past local midnight, from `09:00` / `9:5`. */
function parseClock(text: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (match === null) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  return hour * 60 + minute;
}

/**
 * `daily 09:00` / `weekdays 09:00` / `weekly mon 09:00` / `every 6h`, plus the Chinese spellings
 * the owner actually types. Returns the error as a string: the caller is a tool, and a tool that
 * throws loses the correction the model needed.
 */
export function parseSchedule(raw: string): Schedule | string {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^每天\s*/, "daily ")
    .replace(/^工作日\s*/, "weekdays ")
    .replace(/^每周([日天一二三四五六])\s*/, (_all, day: string) => `weekly ${WEEKDAY_CN[day]} `)
    .trim();

  if (text.startsWith("every")) {
    const match = /^every (\d+) ?(m|min|minutes|h|hour|hours|d|day|days)$/.exec(text);
    if (match === null) return `看不懂的周期：${raw}（支持 every 30m / every 6h / every 2d）`;
    const unit = (match[2] ?? "m").startsWith("m") ? 60_000 : (match[2] ?? "m").startsWith("h") ? 3_600_000 : DAY;
    const everyMs = Number(match[1]) * unit;
    if (everyMs < MIN_EVERY) return `太频繁了：最快 5 分钟一次（收到的是 ${raw}）`;
    return { kind: "every", everyMs };
  }

  const parts = text.split(" ");
  const head = parts[0] ?? "";
  if (head === "daily" || head === "weekdays") {
    const at = parseClock(parts[1] ?? "");
    if (at === undefined) return `看不出几点：${raw}（写成 ${head} 09:00）`;
    return { kind: head, at };
  }
  if (head === "weekly") {
    const day = parts[1] ?? "";
    const weekday = /^\d$/.test(day) ? Number(day) : WEEKDAY_NAMES.indexOf(day);
    if (weekday < 0 || weekday > 6) return `看不出星期几：${raw}（写成 weekly mon 09:00）`;
    const at = parseClock(parts[2] ?? "");
    if (at === undefined) return `看不出几点：${raw}（写成 weekly mon 09:00）`;
    return { kind: "weekly", weekday, at };
  }

  // A bare clock is the smallest thing that can work: `09:00` means every day at nine.
  const at = parseClock(text);
  if (at !== undefined) return { kind: "daily", at };
  return `看不懂的周期：${raw}（支持 daily 09:00 / weekdays 09:00 / weekly mon 09:00 / every 6h）`;
}

/** Local calendar day as `YYYY-MM-DD`. Wall clock in Shanghai, never UTC: 09:00 is 09:00. */
function localDay(at: number): string {
  return new Date(at).toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

/** 0 = Sunday. Derived from the calendar day, so a fixed +08:00 offset cannot shift it. */
function weekdayOf(day: string): number {
  return (Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY) + 4) % 7;
}

export function describe(schedule: Schedule): string {
  if (schedule.kind === "every") {
    const minutes = schedule.everyMs / 60_000;
    if (minutes < 60) return `每 ${minutes} 分钟`;
    if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
    return `每 ${minutes / 60} 小时`;
  }
  const clock = `${String(Math.floor(schedule.at / 60)).padStart(2, "0")}:${String(schedule.at % 60).padStart(2, "0")}`;
  if (schedule.kind === "daily") return `每天 ${clock}`;
  if (schedule.kind === "weekdays") return `工作日 ${clock}`;
  return `每${WEEKDAY_LABELS[schedule.weekday]} ${clock}`;
}

/** First firing strictly after `now`. Anchored for intervals so a restart never drifts the grid. */
export function nextOccurrence(schedule: Schedule, now: number, anchor: number): number {
  if (schedule.kind === "every") {
    const steps = Math.floor((now - anchor) / schedule.everyMs) + 1;
    return anchor + Math.max(1, steps) * schedule.everyMs;
  }
  const clock = `${String(Math.floor(schedule.at / 60)).padStart(2, "0")}:${String(schedule.at % 60).padStart(2, "0")}`;
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = localDay(now + offset * DAY);
    const at = Date.parse(`${day}T${clock}:00+08:00`);
    if (at <= now) continue;
    const weekday = weekdayOf(day);
    if (schedule.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (schedule.kind === "weekly" && weekday !== schedule.weekday) continue;
    return at;
  }
  // Eight days covers every weekly constraint; a schedule must never stop the loop regardless.
  return now + DAY;
}

export function formatWhen(at: number): string {
  return new Date(at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

type RoutineInput = {
  schedule: Schedule;
  text: string;
  /** Resolved again at firing time: the chat may have moved to another conversation. */
  surfaceId: string;
  /** Creation time; interval schedules keep their grid on it. */
  anchor: number;
  /**
   * A command whose output decides whether a round says anything. `baseline` is what it said when
   * the routine was built, so the first round already has something to compare against.
   */
  watch?: { cmd: string; baseline: string };
};

type RoutineState = { phase: "wait"; seen?: string } | { phase: "fire"; at: number; seen?: string };

/**
 * Knocks on the chat's door, and does not give up on the first closed door. A fire that cannot even
 * start is the one failure a routine cannot report on its own — there is no card to fail in — so a
 * throw gets one more attempt ten minutes later (the key is stable, so a start that did get as far
 * as submitting dedupes instead of running twice), and after that a plain-text complaint that lands
 * whether or not a card can be built. Returning false is not retried: the caller above already said
 * why the chat would not take it (budget, no card), and saying it twice helps nobody.
 */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function raceAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined || signal.aborted) return signal?.aborted ? Promise.resolve() : promise;
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void promise.then(done, done);
  });
}

export async function startRoutineTurn(
  surfaceId: string,
  instruction: string,
  key: string,
  options: {
    attempts?: number;
    retryMs?: number;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  const attempts = options.attempts ?? START_ATTEMPTS;
  const signal = options.signal;
  const sleep = options.sleep ?? ((ms: number) => sleepWithSignal(ms, signal));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) {
      log("routines", "routine start cancelled", { surface: surfaceId, key });
      return false;
    }
    try {
      const started = await startTurn(surfaceId, instruction, key);
      if (!started) log("routines", "routine had nowhere to run", { surface: surfaceId, key });
      return started;
    } catch (error) {
      logError("routines", `could not start the routine turn in ${surfaceId} (attempt ${attempt}/${attempts})`, error);
      if (signal?.aborted) break;
      if (attempt < attempts) {
        await raceAbort(sleep(options.retryMs ?? START_RETRY_MS), signal);
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      await notify(
        surfaceId,
        `⏰ 定时任务这轮没跑起来（连试 ${attempts} 次都失败）：${reason.slice(0, 300)}\n下个周期照常。`,
      ).catch((reportError) =>
        logError("routines", `could not report a failed routine start to ${surfaceId}`, reportError),
      );
      return false;
    }
  }
  return false;
}

export const Routine = defineTask<RoutineInput, RoutineState, string>({
  name: "app.routine",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (task, runtime, context) => {
      const at = nextOccurrence(task.input.schedule, Date.now(), task.input.anchor);
      await runtime.sleepUntil(at, { phase: "fire", at }, context);
    },
    fire: async (task, runtime, context) => {
      const surfaceId = surfaceForConversation(task.conversationId) ?? task.input.surfaceId;
      const watch = task.input.watch;
      let seen = task.state.checkpoint.seen ?? watch?.baseline;
      let change = "";
      if (watch !== undefined) {
        const look = await readWatch(watch.cmd, process.cwd());
        if (look.reading === seen) {
          // Nothing moved, so nothing is said. The command already ran; the turn it skips is the part
          // that costs tokens and a card, and this is the whole difference between watching and nagging.
          log("routines", "watch unchanged, no turn", { task: task.id, reading: look.summary });
          const quiet = nextOccurrence(task.input.schedule, Date.now(), task.input.anchor);
          await runtime.sleepUntil(quiet, { phase: "fire", at: quiet, seen: look.reading }, context);
          return;
        }
        change = watchChangeNote(watch.cmd, seen ?? "", look.reading, seen === watch.baseline);
        seen = look.reading;
      }
      // What the chat's ledger says before the turn, so the routine can report what its own run
      // cost: nobody is watching an unattended run spend money.
      const chatConversation = conversationForSurface(surfaceId);
      const before =
        chatConversation === undefined ? undefined : await spentSoFar(runtime, context, chatConversation).catch(() => undefined);
      // The turn is told it is unattended, because the expensive failure mode of a routine is a
      // turn that stops halfway to ask a question nobody is there to answer.
      const instruction = [
        `⏰ 定时任务（无人在线：不要反问我，做完直接在回复里给结果和验证方式）\n\n${task.input.text}`,
        change,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const started = await startRoutineTurn(surfaceId, instruction, `routine:${task.id}:${task.state.checkpoint.at}`, {
        signal: context.abortSignal,
      });
      if (started) log("routines", "routine started a turn", { surface: surfaceId, scheduled: formatWhen(task.state.checkpoint.at) });
      if (started && chatConversation !== undefined && before !== undefined) {
        const after = await spentSoFar(runtime, context, chatConversation).catch(() => undefined);
        if (after !== undefined && after.cost > before.cost) {
          // Bookkeeping must not fault the phase: a fault here would fire the routine a second time.
          await recordSpend(runtime as never, context, task.id, {
            cost: after.cost - before.cost,
            tokens: after.tokens - before.tokens,
            at: Date.now(),
          }).catch((error: unknown) => logError("routines", `could not record routine spend for ${task.id}`, error));
        }
      }
      const at = nextOccurrence(task.input.schedule, Date.now(), task.input.anchor);
      await runtime.sleepUntil(at, { phase: "fire", at, seen }, context);
    },
  },
  abort: async (task, runtime, context) => {
    log("routines", "routine cancelled", { task: task.id, text: task.input.text.slice(0, 60) });
    await settle("app.routine", () =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    );
  },
});

const routine = defineTool({
  name: "routine",
  description:
    "建一个常驻的定时任务：到点自动在聊天里开一轮（跟收到一条消息一样），跑完把结果发到那个聊天。适合「每周一自审日志」「每天早上看有没有红灯」这类。schedule 支持 daily 09:00 / weekdays 09:00 / weekly mon 09:00 / every 6h。给了 watch 就变成「变了才说话」：每轮先跑那条命令，输出跟上次一样就跳过这一轮，不花 token 也不发卡片。",
  parameters: obj({
    text: str({
      description:
        "到点要做的事。写成给自己下的指令：目标 + 边界 + 怎么算做完（例如「读最近 7 天的 logs 和 report 行，挑出 3 条最该改的流程问题，能直接改的直接改」）",
    }),
    schedule: str({ description: "daily HH:MM / weekdays HH:MM / weekly mon HH:MM / every Nm|Nh|Nd" }),
    watch: opt(
      str({
        description:
          "可选：一条 shell 命令（在仓库根目录跑），输出就是「被盯的东西」。适合等 MR 评论 / CI 状态 / 部署结果。建任务时会先跑一次当基线，之后每轮比一次，变了才开一轮并把上次和这次一起交给这一轮。命令必须现在是跑得通的（非零退出现在会直接拒绝建任务）。",
      }),
    ),
  }),
  replay: "safe",
  execute: async (args, api, context) => {
    const schedule = parseSchedule(args.schedule);
    if (typeof schedule === "string") return { output: [{ type: "text" as const, text: schedule }] };
    const anchor = api.now();
    const first = nextOccurrence(schedule, anchor, anchor);
    const surfaceId = surfaceForConversation(api.conversationId) ?? "";
    let watch: RoutineInput["watch"];
    const rawWatch = typeof args.watch === "string" ? args.watch.trim() : "";
    if (rawWatch !== "") {
      // A baseline taken now is what makes the first round quiet: waiting until the first firing to
      // learn the state would either report a change nobody made or miss one that already happened.
      const look = await readWatch(rawWatch, process.cwd());
      if (look.broke) {
        return {
          output: [
            {
              type: "text" as const,
              text: `watch 命令现在跑不通，没建任务（先修好命令再建）：\n$ ${rawWatch}\n${look.summary}\n${look.reading.slice(0, 800)}`,
            },
          ],
        };
      }
      watch = { cmd: rawWatch, baseline: look.reading };
    }
    const existingTask = await api.memo<number>("routine-task", context);
    const taskId =
      existingTask === undefined
        ? ((await api.createTask(
            Routine,
            { schedule, text: args.text, surfaceId, anchor, ...(watch === undefined ? {} : { watch }) },
            // Background: the routine outlives this turn, so the conversation goes idle while it waits.
            { ownership: { kind: "conversation" }, background: true },
            context,
          )) as unknown as number)
        : existingTask;
    if (existingTask === undefined) await api.memo("routine-task", taskId, context);
    const lines = [`建好了：${describe(schedule)}，下次 ${formatWhen(first)} 在聊天里开跑（task ${taskId}）`];
    if (watch !== undefined) {
      lines.push(`盯着：\`${watch.cmd}\``);
      lines.push(`现在的样子：${summarizeWatch(watch.baseline)}`);
      lines.push("没变化就不吭声，变了才开一轮。");
    }
    return { output: [{ type: "text" as const, text: lines.join("\n") }] };
  },
});

function createRoutinesTool(host: Pick<ExtensionHost, "getHarness">) {
  return defineTool({
    name: "routines",
    description: "列出常驻定时任务。传 cancel = 任务 id 取消它，或 cancel = all 全部取消。",
    parameters: obj({
      cancel: opt(str({ description: "任务 id，或 all" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const harness = host.getHarness();
      if (harness === undefined) return { output: [{ type: "text" as const, text: "还没有可用的会话。" }] };
      const inspection = await harness.inspect(context);
      const live = inspection.tasks.filter((entry) => entry.record.kind === "app.routine");
      const idOf = (entry: (typeof live)[number]): string => String(entry.record.id);

      if (typeof args.cancel === "string" && args.cancel.length > 0) {
        const targets = args.cancel === "all" ? live : live.filter((entry) => idOf(entry) === args.cancel);
        if (targets.length === 0) {
          return { output: [{ type: "text" as const, text: `没有这个任务：${args.cancel}` }] };
        }
        // A routine that is running right now is running *inside this turn* — it drove the submission
        // this tool call belongs to — so awaiting its abort would wait for the answer being written.
        // Mark it and let its phase end once the turn does.
        const running: string[] = [];
        for (const entry of targets) {
          if (entry.state.kind === "running") {
            running.push(idOf(entry));
            void harness
              .abortTask(entry.record.id, context)
              .catch((error) => logError("routines", `could not cancel ${idOf(entry)}`, error));
            continue;
          }
          await harness.abortTask(entry.record.id, context);
        }
        const done = targets.length - running.length;
        const text =
          running.length === 0
            ? `取消了 ${done} 个定时任务`
            : `${done === 0 ? "" : `取消了 ${done} 个定时任务；`}${running.join("、")} 正在跑这一轮，跑完就停`;
        return { output: [{ type: "text" as const, text }] };
      }

      if (live.length === 0) return { output: [{ type: "text" as const, text: "现在没有定时任务。" }] };
      const lines = live.map((entry) => {
        const input = entry.record.input as RoutineInput;
        const state = entry.record.state;
        const until =
          state.status === "sleeping" && typeof state.until === "number" ? `下次 ${formatWhen(state.until)}` : "正在跑";
        const watching = input.watch === undefined ? "" : ` · 盯着 ${input.watch.cmd.replace(/\s+/g, " ").slice(0, 40)}`;
        return `· ${describe(input.schedule)}${watching} · ${until} · ${input.text.replace(/\s+/g, " ").slice(0, 40)}（task ${idOf(entry)}）`;
      });
      return { output: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  });
}

export function createRoutineExtension(host: Pick<ExtensionHost, "getHarness">) {
  return defineExtension({ name: "routines", tools: [routine, createRoutinesTool(host)], tasks: [Routine] });
}

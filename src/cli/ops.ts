import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspectPaths, paths as appPaths } from "../paths.ts";
import { humanMs, parseSamples, parseWorkload, stat, topTools } from "../runtime/bench.ts";

export type CliColors = {
  dim: (s: string) => string;
  bold: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
};

export type CliOpsDeps = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  c: CliColors;
  home: string;
};

export type AccessRow = { chatId: string; level: string; conversationId?: number; title?: string };
export type AccessView = { chats: AccessRow[]; envChats: string[]; ownerChat?: string };

function levelMark(c: CliColors, level: string): string {
  if (level === "group") return c.yellow("group ");
  if (level === "owner") return c.green("owner ");
  return c.dim("closed");
}

export function printAccess(c: CliColors, data: AccessView): void {
  if (data.chats.length === 0) {
    console.log(c.dim("  （还没有任何会话级别；有人找 bot 时会给你发一张开放卡）"));
    return;
  }
  for (const row of data.chats) {
    const title = row.title === undefined || row.title.length === 0 ? "" : `  ${row.title}`;
    const conv = row.conversationId === undefined ? "" : c.dim(`  conv ${row.conversationId}`);
    console.log(`  ${levelMark(c, row.level)}  …${row.chatId.slice(-8)}${title}${conv}`);
  }
  const env = data.envChats.length === 0 ? "无" : data.envChats.map((id) => `…${id.slice(-8)}`).join(", ");
  console.log(c.dim(`\n  .env 里列的 chat（默认 owner 级别）：${env}`));
  console.log(
    c.dim(
      `  审批卡发往：${
        data.ownerChat === undefined ? "未记录（先在私聊里给 bot 发一句）" : `…${data.ownerChat.slice(-8)}`
      }`,
    ),
  );
}

/** `durable paths`: the one list of what this checkout owns, and what it may write. */
export function printPaths(c: CliColors, json: boolean): void {
  const rows = inspectPaths();
  if (json) {
    console.log(JSON.stringify({ root: appPaths.root, rows }, null, 2));
    return;
  }
  console.log(`${c.bold(appPaths.root)}`);
  for (const row of rows) {
    const state = row.exists ? (row.problems.length === 0 ? c.green("ok") : c.yellow(row.problems.join(","))) : c.dim("new");
    const source = row.overridden ? c.cyan(row.env ?? "env") : c.dim("default");
    console.log(`  ${row.name.padEnd(15)} ${row.path}`);
    console.log(`  ${"".padEnd(15)} ${c.dim(row.role)}  ${source}  ${state}`);
  }
  console.log(
    c.dim("\n想搬走哪一类，就设对应的环境变量（写进 .env）；data 里是数据库，只备份不清理。"),
  );
}

/** `durable extensions`: what boot installed, read from the manifest it wrote. */
export function printExtensions(c: CliColors, json: boolean): void {
  const file = join(appPaths.data, "extensions.json");
  if (!existsSync(file)) {
    console.log(c.dim("还没有启动过 agent（或启动时还没写成清单）。先 `agentctl start`，再来看。"));
    return;
  }
  const manifest = JSON.parse(readFileSync(file, "utf8")) as {
    at: string;
    extensions: Array<{ name: string; file: string; tools: string[]; sections: number; hooks: number; tasks: number }>;
  };
  if (json) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  const at = new Date(manifest.at);
  console.log(`${c.bold(String(manifest.extensions.length))} 个扩展，启动时写入 ${c.dim(at.toLocaleString("sv-SE"))}`);
  for (const row of manifest.extensions) {
    const extra = [
      row.tools.length > 0 ? `${row.tools.length} tools` : "",
      row.hooks > 0 ? `${row.hooks} hooks` : "",
      row.tasks > 0 ? `${row.tasks} tasks` : "",
    ]
      .filter((part) => part !== "")
      .join(" · ");
    console.log(`  ${row.name.padEnd(18)} ${c.dim(row.file.padEnd(22))} ${c.dim(extra)}`);
  }
}

/** `durable bench`: p50/p95 from what the logs already say, no request sent. */
export function printBench(c: CliColors, days: number, json: boolean): void {
  const since = Date.now() - days * 86_400_000;
  const logFiles = readdirSync(appPaths.logs)
    .filter((name) => /^agent\.log(\.\d+)?$/.test(name))
    .map((name) => join(appPaths.logs, name));
  const lines = logFiles.flatMap((file) => readFileSync(file, "utf8").split("\n"));
  const samples = parseSamples(lines, since);
  const workloadFile = join(appPaths.data, "turns.jsonl");
  const workload = parseWorkload(
    existsSync(workloadFile) ? readFileSync(workloadFile, "utf8").split("\n") : [],
    since,
  );
  const toCard = stat(samples.toCard);
  const toAnswer = stat(samples.toAnswer);
  const seconds = stat(samples.seconds);
  const attempts = stat(samples.attempts);
  const rounds = stat(workload.rounds);
  const calls = stat(workload.calls);

  if (json) {
    console.log(
      JSON.stringify(
        { days, since: new Date(since).toISOString(), turns: samples.turns, cards: samples.cards, rateLimited: samples.rateLimited, toCard, toAnswer, seconds, attempts, workload: { rows: workload.rows, rounds, calls, tools: workload.tools } },
        null,
        2,
      ),
    );
    return;
  }

  const line = (label: string, value: { n: number; p50: number; p95: number } | undefined, format: (n: number) => string) => {
    if (value === undefined) {
      console.log(`  ${label.padEnd(18)} ${c.dim("没有样本")}`);
      return;
    }
    console.log(`  ${label.padEnd(18)} p50 ${format(value.p50).padEnd(8)} p95 ${format(value.p95).padEnd(8)} ${c.dim(`n=${value.n}`)}`);
  };

  console.log(c.bold(`最近 ${days} 天，${samples.turns} 个回合（logs/agent.log）`));
  line("出卡片", toCard, humanMs);
  line("卡片→答案", toAnswer, humanMs);
  line("回合总时长", seconds, (n) => `${n.toFixed(1)}s`);
  line("patch 尝试次数", attempts, (n) => String(n));
  console.log(
    `  ${"限流 230020".padEnd(18)} ${samples.rateLimited === 0 ? c.green("0 次") : c.yellow(`${samples.rateLimited} 次`)}`,
  );
  console.log(c.dim(`\n每回合工作量（turns.jsonl，${workload.rows} 行）`));
  line("rounds", rounds, (n) => String(n));
  line("tool calls", calls, (n) => String(n));
  const top = topTools(workload.tools);
  if (top.length > 0) {
    console.log(`  ${c.dim("最常用的工具")}  ${top.map((row) => `${row.tool} ${row.calls}`).join(" · ")}`);
  }
}

interface TraceSpan {
  id: string;
  parentId?: string;
  name: string;
  startedMs: number;
  endedMs: number;
  attributes: Record<string, unknown>;
  status: { status: string; error?: { message?: string } };
}

/** One line per span, indented by depth: what ran, in what order, and where the time went. */
export function printTrace(c: CliColors, trace: { traceId: string; spans: readonly TraceSpan[] }): void {
  const spans = [...trace.spans].sort((a, b) => a.startedMs - b.startedMs);
  const children = new Map<string | undefined, TraceSpan[]>();
  for (const span of spans) {
    const siblings = children.get(span.parentId) ?? [];
    siblings.push(span);
    children.set(span.parentId, siblings);
  }
  const total = Math.round(Math.max(...spans.map((span) => span.endedMs)) - Math.min(...spans.map((span) => span.startedMs)));
  console.log(c.dim(`${trace.traceId}  ${spans.length} spans  ${total}ms`));

  const label = (span: TraceSpan): string => {
    const a = span.attributes;
    const who = a["tool.name"] ?? a["phase"] ?? a["model"] ?? a["task.name"];
    const outcome = a["tool.result"] ?? a["outcome"];
    return [who, outcome].filter((value) => value !== undefined).join(" ");
  };

  const walk = (parent: string | undefined, depth: number): void => {
    for (const span of children.get(parent) ?? []) {
      const ms = String(Math.round(span.endedMs - span.startedMs)).padStart(6);
      const line = `${"  ".repeat(depth)}${span.name}  ${ms}ms  ${label(span)}`;
      console.log(span.status.status === "error" ? c.red(line) : line);
      walk(span.id, depth + 1);
    }
  };
  walk(undefined, 0);
}

export async function runTrace(deps: CliOpsDeps, args: string[]): Promise<void> {
  const { api, c, home } = deps;
  if (args.includes("--active")) {
    type ActiveTool = { callId: string; tool: string; cwd: string; elapsedMs: number; lastLine: string };
    const { tools } = await api<{ tools: ActiveTool[] }>("/api/tools/active");
    if (tools.length === 0) {
      console.log(c.dim("当前没有正在执行的工具调用。"));
      return;
    }
    for (const item of tools) {
      const sec = (item.elapsedMs / 1000).toFixed(1);
      console.log(`${c.cyan(item.callId)}  ${c.bold(item.tool)}  ${c.yellow(`${sec}s`)}  ${c.dim(item.cwd)}`);
      if (item.lastLine) console.log(`  ${c.dim("↳")} ${item.lastLine}`);
    }
    console.log(c.dim("\n单步中断：durable interrupt <callId>"));
    return;
  }

  const { readTraces, readTracesForSession, readTrace } = await import("../runtime/telemetry.ts");
  const dbPath = join(home, ".data", "agent.sqlite");
  const limitOf = (at: number): number => Math.max(1, Number(args[at]) || 15);
  const sessionAt = args.indexOf("--session");
  const idAt = args.indexOf("--id");

  try {
    if (idAt >= 0) {
      const id = args[idAt + 1];
      if (id === undefined) throw new Error("用法: durable trace --id <traceId>");
      const found = await readTrace(dbPath, id);
      if (found === undefined) {
        console.log(c.dim(`没有这条 trace：${id}`));
        return;
      }
      printTrace(c, found);
      return;
    }

    const rows = sessionAt >= 0
      ? await readTracesForSession(dbPath, Number(args[sessionAt + 1]) || 0, limitOf(sessionAt + 2))
      : await readTraces(dbPath, limitOf(0));
    if (rows.length === 0) {
      console.log(
        c.dim(
          sessionAt >= 0
            ? "这个会话还没有 trace（session.id 从下次重启后的请求开始记录）"
            : "还没有记录任何 trace（首批 span 在 agent 重启后产生）",
        ),
      );
      return;
    }
    for (const row of rows) {
      const when = new Date(row.startedMs).toLocaleTimeString("zh-CN", { hour12: false });
      const badge = row.errors > 0 ? c.red("error") : c.dim("ok   ");
      console.log(
        `${when}  ${badge}  ${String(Math.round(row.ms)).padStart(7)}ms  ${String(row.spans).padStart(3)} spans  ${row.name}  ${c.dim(row.traceId)}`,
      );
    }
    console.log(c.dim("\n看某一轮：durable trace --id <traceId>"));
  } catch (error) {
    console.error(c.red(`读不到 trace：${(error as Error).message}`));
  }
}

type OutboxRow = {
  id: string;
  chatId: string;
  text: string;
  attempts: number;
  createdAt: number;
  nextAt?: number;
  lastError?: string;
  diedAt?: number;
  reason?: "attempts" | "age" | "overflow";
};

function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 70 ? `${flat.slice(0, 70)}…` : flat;
}

export async function runOutbox(deps: CliOpsDeps, args: string[]): Promise<void> {
  const { api, c } = deps;
  const verb = args[0];
  if (verb === "retry" || verb === "drop") {
    const target = args[1];
    const body = target === undefined || target === "all" ? {} : { id: target };
    try {
      const result = await api<{ moved: number }>(`/api/outbox/${verb}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      console.log(
        verb === "retry"
          ? c.green(`放回队列 ${result.moved} 条，下一轮 drain（≤15s）会发。`)
          : c.yellow(`丢掉 ${result.moved} 条死信。`),
      );
    } catch (error) {
      throw new Error(`${target === undefined ? "没有死信" : `没有这条死信：${target}`}（${(error as Error).message}）`);
    }
    return;
  }
  if (verb !== undefined && verb !== "list") throw new Error("用法: durable outbox [retry|drop] [id|all]");

  const view = await api<{ pending: OutboxRow[]; dead: OutboxRow[] }>("/api/outbox");
  if (view.pending.length === 0 && view.dead.length === 0) {
    console.log(c.dim("队列是空的：没有待发消息，也没有死信。"));
    return;
  }
  console.log(`${c.bold("待发")} ${view.pending.length} 条    ${c.bold("死信")} ${view.dead.length} 条`);
  for (const entry of view.pending) {
    const wait =
      entry.nextAt === undefined || entry.nextAt <= Date.now()
        ? "现在"
        : `等${Math.max(1, Math.round((entry.nextAt - Date.now()) / 60_000))}m`;
    console.log(
      `  ${c.cyan(entry.id)}  ${c.dim(`chat=${entry.chatId}`)}  ${c.dim(`第${entry.attempts}次`)}  ${c.dim(wait)}  ${oneLine(entry.text)}`,
    );
  }
  for (const entry of view.dead) {
    const why = entry.reason === "age" ? "超过 24h" : entry.reason === "overflow" ? "队列已满挤出" : `失败 ${entry.attempts} 次`;
    console.log(
      `  ${c.red(entry.id)}  ${c.dim(`chat=${entry.chatId}`)}  ${c.dim(`${why}，${ago(entry.diedAt ?? entry.createdAt)}前`)}  ${oneLine(entry.text)}`,
    );
    if (entry.lastError !== undefined) console.log(`  ${c.dim(`  ↳ ${entry.lastError}`)}`);
  }
  if (view.dead.length > 0) console.log(c.dim("\n重发：durable outbox retry <id|all>    丢掉：durable outbox drop <id|all>"));
}

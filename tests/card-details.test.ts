import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectStageProgress, formatLedgerStages } from "../src/feishu/live-card.ts";
import { stageLine } from "../src/core/activity.ts";
import { approvalCard } from "../src/feishu/card-builder.ts";
import { verdictHeader, WORKING_HEADER } from "../src/feishu/card-status.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { detailPanel } from "../src/feishu/card-status.ts";

/**
 * The folded panel is the only place the owner can see why a turn paused or how it ended, so the
 * trail has to survive the trip into card elements — the card's markdown subset drops more than it
 * shows.
 */

type Panel = {
  header: { title: { content: string } };
  elements: Array<{ tag: string; content?: string } & Record<string, unknown>>;
};

const panel = (details: Parameters<typeof detailPanel>[0]): Panel => detailPanel(details) as unknown as Panel;
const text = (value: Panel): string => value.elements.map((element) => element.content ?? "").join("\n");

test("the trail is written above the steps, and the header counts it", () => {
  const card = panel({
    steps: [{ name: "bash", ok: true, preview: "npm test → 126 pass" }],
    seconds: 171,
    costUsd: 0.0281,
    decisions: [{ at: new Date(2026, 0, 2, 9, 5).getTime(), kind: "approval", text: "你允许了 write · 等了 2 分钟" }],
  });
  // Money and duration stay out of the panel header: the ping under the card says how long, and
  // the money is in the log line and the cost_usd metric.
  assert.match(card.header.title.content, /1 步 · 1 次决策/);
  assert.doesNotMatch(card.header.title.content, /171s|\$/);
  const body = text(card);
  assert.ok(body.indexOf("决策") < body.indexOf("bash"), "the reason comes before the work");
  assert.match(body, /09:05 你允许了 write · 等了 2 分钟/);
});

test("no decisions means no heading and no count", () => {
  const card = panel({ steps: [{ name: "read", ok: false, preview: "" }], seconds: 3, costUsd: 0 });
  assert.doesNotMatch(card.header.title.content, /决策/);
  assert.doesNotMatch(text(card), /决策/);
  assert.match(text(card), /（无输出）/, "an empty preview still says something");
});

test("a table in a step preview is fenced, never a table element", () => {
  const card = panel({
    steps: [{ name: "bash", ok: true, preview: "| a | b |\n| --- | --- |\n| 1 | 2 |" }],
    seconds: 4,
    costUsd: 0,
  });
  // Feishu rejects 230099 / 200621 ("type of element is not supported tag: table, path: ROOT ->
  // elements -> [n](tag: collapsible_panel) …") and throws the patch away, so a table inside the
  // panel would freeze the card on its pre-turn content. The pipes stay readable as a fence.
  assert.equal(
    card.elements.some((element) => element.tag === "table"),
    false,
    "a table element inside a collapsible panel is refused by Feishu",
  );
  assert.match(text(card), /\| 1 \| 2 \|/);
});

/** A turn of `count` steps, each with `size` characters of output. */
const long = (count: number, size: number) => ({
  steps: Array.from({ length: count }, (_, index) => ({
    name: index % 5 === 4 ? "read" : "bash",
    ok: true,
    preview: `${index}`.padEnd(size, "·"),
  })),
  seconds: 600,
  costUsd: 0.2,
});

test("a 60-step turn lists the last 40 and counts the rest by tool", () => {
  const body = text(panel(long(60, 20)));
  assert.match(body, /^更早的 20 步：bash ×16、read ×4/);
  // Numbering keeps counting from the first step of the turn, so "跳到了 43 步" still means something.
  assert.match(body, /21\. ✅/);
  assert.doesNotMatch(body, /^1\. /m, "the dropped steps are not renumbered from one");
});

test("a short turn is listed whole, with no count line", () => {
  const body = text(panel(long(5, 20)));
  assert.doesNotMatch(body, /更早的/);
  assert.match(body, /1\. ✅/);
  assert.match(body, /5\. ✅/);
});

test("previews are spent on the newest steps; older ones keep only their headline", () => {
  const body = text(panel(long(40, 200)));
  assert.ok(body.includes("（输出略）"), "the oldest steps give up their output");
  assert.ok(body.includes("39".padEnd(200, "·")), "the newest step keeps its output");
  // The panel is bounded: 40 × 200 would be 8000 characters of output on its own.
  assert.ok(body.length < 6000 + 40 * 120, `panel body was ${body.length} chars`);
});

test("an earlier step under budget still says it printed nothing", () => {
  const body = text(panel({ steps: [{ name: "read", ok: true, preview: "" }], seconds: 2, costUsd: 0 }));
  assert.match(body, /（无输出）/);
});

test("the panel never prints a duration in its header, and appends duration/cost in its body", () => {
  // The ping right under the card ends with "· 68s"; the panel header must not repeat it.
  const card = panel({ steps: [{ name: "bash", ok: true, preview: "ok" }], seconds: 68, costUsd: 0.0123 });
  assert.match(card.header.title.content, /^\*\*本轮执行详情\*\* · 1 步$/);
  assert.doesNotMatch(card.header.title.content, /68s|s\b/);
  assert.match(text(card), /耗时 1m 8s · 花费 \$0\.0123/);
});

test("the panel shows full triggering prompt and model info when provided", () => {
  const card = panel({
    steps: [{ name: "read", ok: true, preview: "done" }],
    seconds: 12,
    costUsd: 0.005,
    prompt: "应该不是大模型引起的吧，你看的是最新的提交记录吗？",
    model: "deepseek-flash (high)",
  });
  const body = text(card);
  assert.match(body, /\*\*触发消息\*\*/);
  assert.match(body, /应该不是大模型引起的吧，你看的是最新的提交记录吗？/);
  assert.ok(body.indexOf("触发消息") < body.indexOf("read"));
  assert.match(body, /模型 deepseek-flash \(high\)/);
});

test("detailPanel renders stage progress lines in order", () => {
  const p = panel({ steps: [], stages: ["▸ 阶段 2/4：收集日志", "✓ 阶段 1/4：定位问题"] });
  const raw = JSON.stringify(p);
  assert.match(raw, /阶段进度/);
  assert.match(raw, /阶段 2\/4：收集日志/);
  assert.ok(raw.indexOf("阶段 2/4：收集日志") < raw.indexOf("阶段 1/4：定位问题"));
});

test("ledger and sub-agent stage formatting expose concise progress", () => {
  assert.deepEqual(formatLedgerStages({ title: "排查", items: [{ text: "定位", done: true }, { text: "修复", done: false }, { text: "验证", done: false }], at: 0 }).progressTag, "阶段 2/3");
  const blocked = formatLedgerStages({ title: "排查", items: [{ text: "定位", done: false, blocked: "等权限" }], at: 0 });
  assert.match(blocked.lines[0] ?? "", /阻塞：等权限/);
  const done = formatLedgerStages({ title: "排查", items: [{ text: "定位", done: true }], at: 0 });
  assert.equal(done.progressTag, "已完成 1/1");
  assert.match(stageLine({ conversationId: 1, role: "实现代码", steps: 2, tool: "bash", live: true, startedAt: 0, endedAt: null, state: "live" }, 5_000), /▸ 实现代码 · 5s · bash/);
});


test("working, verdict and approval headers no longer carry the PiLot prefix", () => {
  assert.equal(WORKING_HEADER.title, "处理中");
  assert.doesNotMatch(String(WORKING_HEADER.title), /PiLot · /);
  const verdict = verdictHeader({ title: "已完成", template: "green" });
  assert.equal(verdict.title, "已完成");
  assert.doesNotMatch(String(verdict.title), /PiLot · /);
  const approval = approvalCard({
    callId: "call-1",
    conversationId: 7,
    tool: "bash",
    summary: "npm test",
    reason: "测试命令确认",
    surfaceId: "oc_test",
    timeoutMs: 300_000,
  });
  assert.doesNotMatch(JSON.stringify(approval), /PiLot · /);
});

test("collectStageProgress keeps pending sub-agents in the denominator", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stage-progress-"));
  const dbPath = join(dir, "store.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      create table conversations (id integer primary key, owner_task_id integer);
      create table tasks (id integer primary key, conversation_id integer, status text, record text);
      create table entries (id integer primary key, conversation_id integer, record text);
      insert into tasks values (10, 1, 'completed', '{"startedAt":100,"endedAt":110,"state":{"status":"done"}}');
      insert into conversations values (1, null), (2, 10), (3, 10);
      insert into tasks values (21, 2, 'completed', '{"startedAt":101,"endedAt":102,"state":{"status":"done"}}');
      insert into tasks values (22, 3, 'running', '{"startedAt":103,"state":{"status":"running"}}');
      insert into tasks values (23, 4, 'completed', '{}');
      insert into conversations values (4, 10);
    `);
  } finally {
    db.close();
  }
  try {
    const progress = await collectStageProgress(dbPath, 1, 0, 5_000, async () => ({ byConversation: {} }));
    assert.equal(progress.progressTag, "阶段 2/3");
    assert.equal(progress.lines.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectStageProgress ignores ledgers not updated in the current turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stage-ledger-stale-"));
  const dbPath = join(dir, "store.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      create table conversations (id integer primary key, owner_task_id integer);
      create table tasks (id integer primary key, conversation_id integer, status text, record text);
      create table entries (id integer primary key, conversation_id integer, record text);
    `);
  } finally {
    db.close();
  }
  try {
    const staleOpen = await collectStageProgress(dbPath, 1, 2_000, 5_000, async () => ({
      byConversation: {
        "1": {
          title: "旧任务",
          items: [
            { text: "步骤一", done: true },
            { text: "步骤二", done: false },
          ],
          at: 1_999,
        },
      },
    }));
    assert.deepEqual(staleOpen, { lines: [] });

    const staleDone = await collectStageProgress(dbPath, 1, 2_000, 5_000, async () => ({
      byConversation: {
        "1": { title: "旧任务", items: [{ text: "步骤一", done: true }], at: 1_000 },
      },
    }));
    assert.deepEqual(staleDone, { lines: [] });

    const current = await collectStageProgress(dbPath, 1, 2_000, 5_000, async () => ({
      byConversation: {
        "1": {
          title: "本轮任务",
          items: [
            { text: "定位", done: true },
            { text: "修复", done: false },
          ],
          at: 2_000,
        },
      },
    }));
    assert.equal(current.progressTag, "阶段 2/2");
    assert.deepEqual(current.lines, ["▸ 阶段 2/2：修复", "✓ 阶段 1/2：定位"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

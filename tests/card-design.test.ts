import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalCard, card, CARD_BUDGET_BYTES } from "../src/feishu/card-builder.ts";
import { detailPanel } from "../src/feishu/card-status.ts";
import { renderLive } from "../src/feishu/live-card.ts";

const bodyOf = (built: Record<string, unknown>) =>
  built["body"] as { padding?: string; vertical_spacing?: string; elements: Array<Record<string, unknown>> };

test("card and approvalCard share DESIGN.md Card 2.0 body padding and spacing", () => {
  const plain = bodyOf(card("已修复。"));
  assert.equal(plain.padding, "12px 16px 12px 16px");
  assert.equal(plain.vertical_spacing, "10px");

  const approval = bodyOf(
    approvalCard({
      callId: "call-1",
      conversationId: 7,
      tool: "bash",
      summary: "npm test",
      reason: "测试命令确认",
      surfaceId: "oc_test",
      timeoutMs: 300_000,
    }),
  );
  assert.equal(approval.padding, "12px 16px 12px 16px");
  assert.equal(approval.vertical_spacing, "10px");
});

test("card separates body from footer with hr and omits hr when there is no footer", () => {
  const withFooter = bodyOf(card("正文结论。", "12s · deepseek-flash"));
  assert.equal(withFooter.elements.map((el) => el["tag"]).join(","), "markdown,hr,markdown");

  const withButtons = bodyOf(card("请选择操作。", undefined, [{ label: "继续", value: { kind: "continue" }, type: "primary" }]));
  assert.equal(withButtons.elements.map((el) => el["tag"]).join(","), "markdown,hr,column_set");

  const noFooter = bodyOf(card("纯正文回复。", undefined, undefined, undefined, undefined, { callout: "green-50", prompt: "触发消息" }));
  assert.equal(noFooter.elements.some((el) => el["tag"] === "hr"), false);
  assert.equal(noFooter.elements.length, 2);
});

test("detailPanel applies valid Card 2.0 header, border, and metrics divider", () => {
  const built = detailPanel({
    steps: [{ name: "read", ok: true, preview: "ok" }],
    seconds: 12,
    costUsd: 0.004,
    model: "claude-sonnet-4-5",
  }) as {
    header: { background_color?: string; background_style?: string; padding?: string };
    border: { color?: string; corner_radius?: string };
    padding?: string;
    elements: Array<Record<string, unknown>>;
  };
  assert.equal(built.header.background_color, "grey");
  assert.equal(built.header.background_style, undefined);
  assert.equal(built.header.padding, "6px 10px 6px 10px");
  assert.equal(built.border.color, "grey");
  assert.equal(built.border.corner_radius, "8px");
  assert.equal(built.padding, "10px 12px 10px 12px");
  assert.equal(built.elements.at(-2)?.["tag"], "hr");
  assert.equal(built.elements.at(-1)?.["text_size"], "notation");
});

test("card renders table header_style grey and keeps detailPanel when only stages exist", () => {
  const withTable = bodyOf(card("| Col |\n| --- |\n| Val |"));
  const table = withTable.elements.find((el) => el["tag"] === "table") as { header_style?: { background_style?: string } };
  assert.equal(table.header_style?.background_style, "grey");

  const stageOnly = bodyOf(card("done", undefined, undefined, undefined, { steps: [], decisions: [], seconds: 5, costUsd: 0, stages: ["▸ 阶段 1/2：检查日志"] }));
  assert.equal(stageOnly.elements.some((el) => el["tag"] === "collapsible_panel"), true);
});

test("approvalCard separates request callout from decision controls with hr and stays within budget", () => {
  const built = approvalCard({
    callId: "call-2",
    conversationId: 7,
    tool: "bash",
    summary: "rm -rf /tmp/demo",
    reason: "删除目录确认",
    surfaceId: "oc_test",
    timeoutMs: 300_000,
  });
  const body = bodyOf(built);
  assert.deepEqual(
    body.elements.map((el) => el["tag"]),
    ["column_set", "hr", "markdown", "column_set"],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(built), "utf8") <= CARD_BUDGET_BYTES);
});

test("renderLive fallback avoids decorative thinking emoji", () => {
  const out = renderLive({ text: "", tools: [], thinking: "", at: Date.now() } as never);
  assert.equal(out, "处理中…");
  assert.equal(out.includes("🤔"), false);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalCard,
  card,
  LIVE_BODY_ELEMENT_ID,
  streamingCard,
} from "../src/feishu/card-builder.ts";
import { buildModelCard, decodeModelOption, encodeModelOption } from "../src/feishu/parsing.ts";
import { formatLedgerStages, progressBar } from "../src/feishu/live-card.ts";
import { createFeishuBridgeState } from "../src/feishu/state.ts";
import { createFeishuDelivery } from "../src/feishu/delivery.ts";
import type { FeishuIm } from "../src/feishu/gw.ts";

test("streamingCard emits CardKit 2.0 streaming_mode and live_body element", () => {
  const built = streamingCard("正在分析…", {
    header: { template: "blue", title: "处理中", icon: { token: "time_outlined", color: "blue" } },
    prompt: "帮我检查日志",
    buttons: [{ label: "停止", value: { kind: "stop" }, type: "danger", icon: { token: "stop_outlined" } }],
  }) as {
    schema: string;
    config: { streaming_mode: boolean; streaming_config?: { print_strategy?: string } };
    body: { elements: Array<Record<string, unknown>> };
  };
  assert.equal(built.schema, "2.0");
  assert.equal(built.config.streaming_mode, true);
  assert.equal(built.config.streaming_config?.print_strategy, "fast");
  const liveEl = built.body.elements.find((el) => el["element_id"] === LIVE_BODY_ELEMENT_ID);
  assert.ok(liveEl !== undefined, "streaming card must expose live_body markdown element");
  assert.equal(liveEl["tag"], "markdown");
  assert.equal(liveEl["content"], "正在分析…");
  const row = built.body.elements.at(-1) as { columns: Array<{ elements: Array<{ icon?: { token?: string } }> }> };
  assert.equal(row.columns[0]?.elements[0]?.icon?.token, "stop_outlined");
});

test("approvalCard attaches native confirm popups on high-risk and all grants, and strips them once settled", () => {
  const req = {
    callId: "c-risk",
    conversationId: 1,
    grantKey: "rm",
    tool: "bash",
    summary: "rm -rf /tmp/foo",
    reason: "删除文件",
    surfaceId: "oc_1",
    timeoutMs: 60_000,
  };
  const pending = approvalCard(req) as { body: { elements: Array<Record<string, unknown>> } };
  const btnRow = pending.body.elements.at(-1) as {
    columns: Array<{ elements: Array<{ text: { content: string }; confirm?: { title: { content: string } }; icon?: { token: string } }> }>;
  };
  const buttons = btnRow.columns.map((col) => col.elements[0]!);
  assert.equal(buttons[0]?.icon?.token, "yes_outlined");
  assert.ok(buttons[0]?.confirm !== undefined, "high-risk allow button needs confirm modal");
  assert.ok(buttons.find((b) => b.text.content === "本会话允许这类")?.confirm !== undefined);
  assert.ok(buttons.find((b) => b.text.content === "本会话全部允许")?.confirm !== undefined);
  const deny = buttons.find((b) => b.text.content === "拒绝");
  assert.equal(deny?.icon?.token, "close_outlined");
  assert.equal(deny?.confirm, undefined, "deny must stay one-tap");

  const settled = approvalCard(req, { ok: true, by: "feishu", pick: "allow", waitedMs: 3_000 }) as {
    body: { elements: Array<Record<string, unknown>> };
  };
  const settledRow = settled.body.elements.at(-1) as {
    columns: Array<{ elements: Array<{ confirm?: unknown; disabled?: boolean }> }>;
  };
  for (const col of settledRow.columns) {
    assert.equal(col.elements[0]?.disabled, true);
    assert.equal(col.elements[0]?.confirm, undefined);
  }
});

test("buildModelCard renders Card 2.0 select_static dropdown and encodes/decodes options cleanly", () => {
  const encoded = encodeModelOption("magpie", "group/fast");
  assert.deepEqual(decodeModelOption(encoded), { provider: "magpie", modelId: "group/fast" });
  assert.equal(decodeModelOption("malformed"), undefined);

  const view = buildModelCard({
    catalog: [
      { provider: "magpie", id: "group/fast", thinkingLevels: ["low", "medium"] },
      { provider: "openai", id: "gpt-5", thinkingLevels: ["medium", "high"] },
    ],
    conversationId: 42,
    provider: "magpie",
    modelId: "group/fast",
    thinking: "medium",
    defaultModelId: "gpt-5",
  });
  const built = card(view.markdown, view.meta, undefined, view.header, undefined, { select: view.select }) as {
    header: { title: { content: string } };
    body: { elements: Array<Record<string, unknown>> };
  };
  assert.equal(built.header.title.content, "切换模型");
  const select = built.body.elements.find((el) => el["tag"] === "select_static") as {
    name: string;
    initial_option?: string;
    options: Array<{ text: { content: string }; value: string }>;
  };
  assert.ok(select !== undefined, "expected select_static element");
  assert.equal(select.initial_option, encoded);
  assert.equal(select.options.length, 2);
});

test("formatLedgerStages includes compact progress bar while preserving stage prefixes", () => {
  assert.equal(progressBar(2, 4, 4), "██░░");
  const prog = formatLedgerStages({
    title: "发布流程",
    at: 1,
    items: [
      { id: "1", text: "编译", done: true },
      { id: "2", text: "单测", done: false },
      { id: "3", text: "上线", done: false },
    ],
  });
  assert.match(prog.lines[0] ?? "", /^▸ 阶段 2\/3：单测$/);
  assert.match(prog.lines[1] ?? "", /^✓ 阶段 1\/3：编译$/);
  assert.equal(prog.progressTag, "阶段 2/3");
  assert.equal(prog.progressBar, "██░░░░");
});

test("CardKit streaming falls back cleanly to im/v1 reply and patch when permission is denied", async () => {
  const bridgeState = createFeishuBridgeState();
  const events: string[] = [];
  const fakeIm: FeishuIm = {
    message: {
      async create() {
        return { code: 0, msg: "ok", data: { message_id: "m-create" } };
      },
      async reply() {
        events.push("im.reply");
        return { code: 0, msg: "ok", data: { message_id: "m-1" } };
      },
      async patch() {
        events.push("im.patch");
        return { code: 0, msg: "ok" };
      },
      async get() {
        return { code: 0, msg: "ok", data: { items: [] } };
      },
    },
    messageResource: {
      async get() {
        return {};
      },
    },
    messageReaction: {
      async create() {
        return { code: 0, msg: "ok", data: { reaction_id: "r-1" } };
      },
      async delete() {
        return { code: 0, msg: "ok" };
      },
    },
    async botOpenId() {
      return "ou_bot";
    },
    cardkit: {
      async create() {
        events.push("cardkit.create");
        throw Object.assign(new Error("feishu 99991672: no permission"), { code: 99991672 });
      },
      async streamContent() {
        events.push("cardkit.stream");
      },
      async update() {
        events.push("cardkit.update");
      },
      async settings() {
        events.push("cardkit.settings");
      },
    },
  };

  const delivery = createFeishuDelivery({
    bridgeState,
    im: fakeIm,
    runtime: { harness: { commit: async () => undefined, snapshot: async () => undefined } } as never,
    threadForChat: async () => false,
  });

  const sentId = await delivery.replyCard("parent-1", "处理中…", undefined, { streaming: true });
  assert.equal(sentId, "m-1");
  assert.equal(bridgeState.cardkitAvailable(), false, "99991672 must trigger CardKit backoff");
  assert.equal(await delivery.streamLiveBody("m-1", "hello"), false);
  await delivery.patchCard("m-1", "done");
  assert.deepEqual(events, ["cardkit.create", "im.reply", "im.patch"]);
});

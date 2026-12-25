import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLARIFY_CARD_MAX,
  CLARIFY_CARD_TTL_MS,
  MAX_OPTION_CHARS,
  MAX_OPTIONS,
  MAX_QUESTION_CHARS,
  claimClarify,
  clarifyExtension,
  getPendingClarify,
  normalizeClarify,
  rememberClarifyCard,
  takeClarify,
  takeClarifyCard,
  takePendingClarify,
} from "../src/extensions/clarify.ts";
import { CLARIFY_INPUT, clarifyButtons, settledClarifyCard } from "../src/feishu/clarify-card.ts";
import { turnEnded, turnStarted } from "../src/extensions/turn-lifecycle.ts";
import { card } from "../src/feishu/card-builder.ts";

test("ask_clarify trims options, drops empty ones and caps the list at four", () => {
  const normalized = normalizeClarify("  看哪个环境？ ", [" dev ", "", "   ", "prod", "staging", "local", "extra"]);
  assert.equal(normalized.ok, true);
  if (!normalized.ok) return;
  assert.equal(normalized.question, "看哪个环境？");
  assert.deepEqual(normalized.options, ["dev", "prod", "staging", "local"]);
  assert.equal(normalized.options.length, MAX_OPTIONS);
});

test("ask_clarify rejects a blank question or fewer than two non-empty options", () => {
  assert.equal(normalizeClarify("  ", ["a", "b"]).ok, false);
  assert.equal(normalizeClarify("去哪？", ["", "  ", "only"]).ok, false);
  assert.equal(normalizeClarify("去哪？", []).ok, false);
});

test("ask_clarify bounds question and option lengths", () => {
  const normalized = normalizeClarify("问".repeat(MAX_QUESTION_CHARS + 30), [
    "选".repeat(MAX_OPTION_CHARS + 10),
    "另一个选项",
  ]);
  assert.equal(normalized.ok, true);
  if (!normalized.ok) return;
  assert.equal(normalized.question.length, MAX_QUESTION_CHARS);
  assert.equal(normalized.options[0]?.length, MAX_OPTION_CHARS);
});

test("ask_clarify records the options for the settlement and returns a stop instruction", async () => {
  const tool = clarifyExtension.tools.find((entry) => entry.name === "ask_clarify") as unknown as {
    execute: (
      args: { question: string; options: string[] },
      api: { conversationId: number },
    ) => Promise<{ output: Array<{ type: string; text: string }> }>;
  };
  assert.ok(tool !== undefined);
  const result = await tool.execute({ question: " 看哪个环境？ ", options: ["线上", "测试"] }, { conversationId: 91 });
  assert.match(result.output[0]?.text ?? "", /已记录澄清选项/);
  const stored = takeClarify("91");
  assert.equal(stored?.question, "看哪个环境？");
  assert.deepEqual(stored?.options, ["线上", "测试"]);

  const invalid = await tool.execute({ question: "去哪？", options: ["", "a"] }, { conversationId: 92 });
  assert.match(invalid.output[0]?.text ?? "", /参数不合法/);
  assert.equal(takeClarify("92"), undefined);
});

test("a clarification is read once and cleared when its turn ends", () => {
  claimClarify("21", { question: "查哪个？", options: ["线上", "测试"], at: 1_000 });
  assert.deepEqual(takeClarify("21"), { question: "查哪个？", options: ["线上", "测试"], at: 1_000 });
  assert.equal(takeClarify("21"), undefined);

  claimClarify("22", { question: "查哪个？", options: ["线上", "测试"], at: 2_000 });
  turnEnded(22);
  assert.equal(takeClarify("22"), undefined);
});

test("a pending clarification clears when the next turn starts and the map stays bounded", () => {
  claimClarify("93001", { question: "查哪个？", options: ["线上", "测试"], at: Date.now() });
  assert.equal(getPendingClarify(93001)?.question, "查哪个？");
  turnStarted(93001);
  assert.equal(getPendingClarify(93001), undefined);

  for (let i = 0; i < CLARIFY_CARD_MAX + 5; i++) {
    claimClarify(String(93100 + i), { question: "查哪个？", options: ["线上", "测试"], at: Date.now() });
  }
  assert.equal(getPendingClarify(93100), undefined);
  assert.equal(getPendingClarify(93100 + CLARIFY_CARD_MAX + 4)?.question, "查哪个？");
});

test("clarify buttons are stateless: the first option is primary and each value carries the choice", () => {
  const buttons = clarifyButtons("oc_1", ["看线上", "看测试"], {
    replyTo: "om_9",
    threadId: "omt_7",
    chatType: "group",
    question: "查哪个环境？",
    thread: true,
  });
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[0], {
    label: "看线上",
    type: "primary",
    value: {
      kind: "clarify",
      chatId: "oc_1",
      choice: "看线上",
      options: ["看线上", "看测试"],
      question: "查哪个环境？",
      messageId: "om_9",
      threadId: "omt_7",
      chatType: "group",
      thread: true,
    },
  });
  assert.deepEqual(buttons[1], {
    label: "看测试",
    type: "default",
    value: {
      kind: "clarify",
      chatId: "oc_1",
      choice: "看测试",
      options: ["看线上", "看测试"],
      question: "查哪个环境？",
      messageId: "om_9",
      threadId: "omt_7",
      chatType: "group",
      thread: true,
    },
  });

  const plain = clarifyButtons("oc_2", ["A", "B"]);
  assert.deepEqual(plain[0]?.value, {
    kind: "clarify",
    chatId: "oc_2",
    choice: "A",
    options: ["A", "B"],
    thread: false,
  });
});

test("settledClarifyCard disables every button and highlights only the chosen option", () => {
  const frozen = settledClarifyCard(
    "要我现在直接合掉 !268，然后建 dev 发布单吗？",
    ["我直接合 !268，然后建 dev 发布单", "你自己合 !268，合完我继续", "先不部署，保留 MR 待定"],
    "你自己合 !268，合完我继续",
  ) as { body: { elements: Array<Record<string, unknown>> } };
  const buttons = frozen.body.elements.filter((el) => el["tag"] === "button");
  assert.equal(buttons.length, 3);
  for (const button of buttons) {
    assert.equal(button["disabled"], true);
    assert.equal(button["width"], "fill");
  }
  assert.equal(buttons[0]?.["type"], "default");
  assert.equal(buttons[1]?.["type"], "primary");
  assert.equal(buttons[2]?.["type"], "default");
});

test("long clarify buttons stack full-width with explicit hover_tips instead of cramming into one row", () => {
  const buttons = clarifyButtons("oc_1", ["线上具体用户/订单扣费异常", "看今天视频计费改动（MR/方案）"]);
  const built = card("请选择排查方向", undefined, buttons) as unknown as {
    body: { elements: Array<Record<string, unknown>> };
  };
  const renderedButtons = built.body.elements.filter((el) => el["tag"] === "button");
  assert.equal(renderedButtons.length, 2);
  assert.equal(renderedButtons[0]?.["width"], "fill");
  assert.deepEqual(renderedButtons[0]?.["hover_tips"], {
    tag: "plain_text",
    content: "线上具体用户/订单扣费异常",
  });
  assert.equal(renderedButtons[1]?.["width"], "fill");
  assert.deepEqual(renderedButtons[1]?.["hover_tips"], {
    tag: "plain_text",
    content: "看今天视频计费改动（MR/方案）",
  });
});

test("clarify card offers a free-text box in its own form, leaving option buttons stateless", () => {
  const buttons = clarifyButtons("oc_1", ["线上具体用户/订单扣费异常", "看今天视频计费改动（MR/方案）"], { question: "查哪个环境？", replyTo: "om_9" });
  const built = card("查哪个环境？", undefined, buttons, undefined, undefined, { freeInput: CLARIFY_INPUT }) as unknown as {
    body: { elements: Array<Record<string, unknown>> };
  };
  const form = built.body.elements.find((el) => el["tag"] === "form");
  assert.ok(form !== undefined);
  const inner = form["elements"] as Array<Record<string, unknown>>;
  const input = inner.find((el) => el["tag"] === "input");
  assert.deepEqual({ name: input?.["name"], max: input?.["max_length"] }, { name: "clarify_reply", max: 500 });
  const submit = inner.find((el) => el["tag"] === "button");
  assert.equal(submit?.["name"], "clarify-free_0");
  assert.equal(submit?.["form_action_type"], "submit");
  // The two option buttons stay outside the form with their values intact.
  const optionButtons = built.body.elements.filter((el) => el["tag"] === "button");
  assert.equal(optionButtons.length, 2);
  assert.equal((optionButtons[0]?.["value"] as Record<string, unknown>)["kind"], "clarify");
});

test("a typed answer freezes the clarify card with the typed text highlighted", () => {
  const frozen = settledClarifyCard("查哪个环境？", ["看线上", "看测试"], "先看 staging 再看 prod") as {
    body: { elements: Array<Record<string, unknown>> };
  };
  const buttons = frozen.body.elements.filter((el) => el["tag"] === "button");
  assert.equal(buttons.length, 3);
  assert.equal(buttons[2]?.["type"], "primary");
  assert.equal(buttons[2]?.["disabled"], true);
  assert.deepEqual(buttons[2]?.["text"], { tag: "plain_text", content: "先看 staging 再看 prod" });
});

test("clarify card context is keyed per card and per chat for stale-card settlement", () => {
  rememberClarifyCard("om_card", { chatId: "oc_9", question: "查哪个？", options: ["A", "B"], messageId: "om_q" });
  const pending = takePendingClarify("oc_9");
  assert.deepEqual(pending, { cardId: "om_card", question: "查哪个？", options: ["A", "B"] });
  assert.equal(takePendingClarify("oc_9"), undefined);
  const ctx = takeClarifyCard("om_card");
  assert.equal(ctx?.chatId, "oc_9");
  assert.equal(takeClarifyCard("om_card"), undefined);
});

test("clarify card entries expire after CLARIFY_CARD_TTL_MS in both maps", () => {
  const base = 1_000_000;
  rememberClarifyCard("om_ttl", { chatId: "oc_ttl", question: "过期？", options: ["A", "B"] }, base);
  assert.equal(takeClarifyCard("om_ttl", base + CLARIFY_CARD_TTL_MS), undefined);
  assert.equal(takePendingClarify("oc_ttl", base + CLARIFY_CARD_TTL_MS), undefined);
});

test("evicting an old clarify card also evicts its pending chat entry", () => {
  const base = 2_000_000;
  for (let i = 0; i <= CLARIFY_CARD_MAX; i++) {
    rememberClarifyCard(`om_cap_${i}`, { chatId: `oc_cap_${i}`, question: `Q${i}`, options: ["A", "B"] }, base + i);
  }
  assert.equal(takeClarifyCard("om_cap_0", base + CLARIFY_CARD_MAX + 1), undefined);
  assert.equal(takePendingClarify("oc_cap_0", base + CLARIFY_CARD_MAX + 1), undefined);
  assert.equal(takeClarifyCard(`om_cap_${CLARIFY_CARD_MAX}`, base + CLARIFY_CARD_MAX + 1)?.chatId, `oc_cap_${CLARIFY_CARD_MAX}`);
});

test("taking an older clarify card does not clear a newer pending card in the same chat", () => {
  const base = 3_000_000;
  rememberClarifyCard("om_same_1", { chatId: "oc_same", question: "Q1", options: ["A", "B"] }, base);
  rememberClarifyCard("om_same_2", { chatId: "oc_same", question: "Q2", options: ["C", "D"] }, base + 1);
  assert.equal(takeClarifyCard("om_same_1", base + 2)?.question, "Q1");
  assert.deepEqual(takePendingClarify("oc_same", base + 2), {
    cardId: "om_same_2",
    question: "Q2",
    options: ["C", "D"],
  });
  assert.equal(takeClarifyCard("om_same_2", base + 2)?.question, "Q2");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModelCard, parseModelCommand, pickModelChoices, resolveModelPick, settledModelCard } from "../src/feishu/parsing.ts";

/**
 * `/model` in the Feishu chat. The line under an answer card used to be tested here too; it now
 * carries only the files a turn touched (`touchedLine`, pinned in turn-touched.test.ts).
 */

test("/model forms", () => {
  assert.deepEqual(parseModelCommand(""), { kind: "list" });
  assert.deepEqual(parseModelCommand("   "), { kind: "list" });
  assert.deepEqual(parseModelCommand("vendor/model-pro"), {
    kind: "set",
    modelId: "vendor/model-pro",
  });
  assert.deepEqual(parseModelCommand("default auto/glm-5.3"), { kind: "default", modelId: "auto/glm-5.3" });
  assert.deepEqual(parseModelCommand("thinking high"), { kind: "thinking", level: "high" });
  // A model id that merely starts with a keyword is still an id.
  assert.deepEqual(parseModelCommand("defaultish/x"), { kind: "set", modelId: "defaultish/x" });
});

test("resolveModelPick works across providers and slashed magpie ids", () => {
  const catalog = [
    { provider: "magpie", id: "auto/glm-5.3", thinkingLevels: [] },
    { provider: "magpie", id: "sitin-deepseek/deepseek-v3", thinkingLevels: ["low", "high"] },
    { provider: "openai", id: "gpt-4o", thinkingLevels: [] },
    { provider: "anthropic", id: "claude-sonnet-4-5", thinkingLevels: ["medium", "high"] },
  ];

  assert.equal(resolveModelPick(catalog, "gpt-4o", "magpie")?.provider, "openai");
  assert.equal(resolveModelPick(catalog, "anthropic/claude-sonnet-4-5", "openai")?.id, "claude-sonnet-4-5");
  assert.equal(resolveModelPick(catalog, "auto/glm-5.3", "magpie")?.provider, "magpie");
  assert.equal(resolveModelPick(catalog, "missing-model", "openai"), undefined);
});

test("pickModelChoices scopes to active provider and falls back cleanly", () => {
  const catalog = [
    { provider: "magpie", id: "auto/x", thinkingLevels: [] },
    { provider: "magpie", id: "sitin-deepseek/deepseek-v3", thinkingLevels: [] },
    { provider: "openai", id: "gpt-4o", thinkingLevels: [] },
    { provider: "openai", id: "o3", thinkingLevels: [] },
  ];

  const openaiPicks = pickModelChoices(catalog, "openai", "gpt-4o");
  assert.deepEqual(
    openaiPicks.map((item) => `${item.provider}/${item.id}`),
    ["openai/gpt-4o", "openai/o3"],
  );

  const magpiePicks = pickModelChoices(catalog, "magpie", "sitin-deepseek/deepseek-v3");
  assert.deepEqual(
    magpiePicks.map((item) => item.id),
    ["sitin-deepseek/deepseek-v3"],
  );
});

test("pickModelChoices keeps magpie routing groups ahead of concrete models but still hides auto/*", () => {
  const catalog = [
    { provider: "magpie", id: "auto/glm-5.3", thinkingLevels: [] },
    { provider: "magpie", id: "vendor/deepseek-v3", thinkingLevels: [] },
    { provider: "magpie", id: "group/smart-split", thinkingLevels: [] },
    { provider: "magpie", id: "vendor/glm-5.3", thinkingLevels: [] },
    { provider: "magpie", id: "group/long-context", thinkingLevels: [] },
  ];

  const picks = pickModelChoices(catalog, "magpie", "vendor/deepseek-v3");
  assert.deepEqual(
    picks.map((item) => item.id),
    ["vendor/deepseek-v3", "group/smart-split", "group/long-context", "vendor/glm-5.3"],
  );
  assert.ok(!picks.some((item) => item.id.startsWith("auto/")));
});

test("buildModelCard moves current label and primary highlight after switching models", () => {
  const catalog = [
    { provider: "magpie", id: "new-sitin-deepseek/deepseek-flash", thinkingLevels: ["low", "high"] },
    { provider: "magpie", id: "group/smart-split", thinkingLevels: ["low", "high"] },
    { provider: "magpie", id: "deepseek/deepseek-flash", thinkingLevels: ["low", "high"] },
  ];

  const before = buildModelCard({
    catalog,
    conversationId: 67,
    provider: "magpie",
    modelId: "new-sitin-deepseek/deepseek-flash",
    thinking: "high",
    defaultModelId: "new-sitin-deepseek/deepseek-flash",
  });
  assert.match(before.markdown, /当前：`magpie\/new-sitin-deepseek\/deepseek-flash`/);
  assert.deepEqual(
    before.buttons.map((b) => [b.label, b.type]),
    [
      ["new-sitin-deepseek/deepseek-flash", "primary"],
      ["group/smart-split", "default"],
      ["deepseek/deepseek-flash", "default"],
    ],
  );

  const after = buildModelCard({
    catalog,
    conversationId: 67,
    provider: "magpie",
    modelId: "group/smart-split",
    thinking: "high",
    defaultModelId: "new-sitin-deepseek/deepseek-flash",
  });
  assert.equal(after.meta, "🤖 模型");
  assert.match(after.markdown, /当前：`magpie\/group\/smart-split`/);
  assert.deepEqual(
    after.buttons.map((b) => [b.label, b.type]),
    [
      ["group/smart-split", "primary"],
      ["new-sitin-deepseek/deepseek-flash", "default"],
      ["deepseek/deepseek-flash", "default"],
    ],
  );
});

test("settledModelCard drops buttons and confirms the chosen model", () => {
  const settled = settledModelCard({
    provider: "magpie",
    modelId: "group/smart-split",
    thinking: "high",
    defaultModelId: "new-sitin-deepseek/deepseek-flash",
  });
  assert.equal(settled.meta, "🤖 模型 · 如需再换请发 /model");
  assert.match(settled.markdown, /^✅ 已切到 `magpie\/group\/smart-split` · thinking \*\*high\*\*（下一轮生效）/m);
  assert.match(settled.markdown, /默认：`new-sitin-deepseek\/deepseek-flash`/);
  assert.equal("buttons" in settled, false);

  const withoutDefault = settledModelCard({
    provider: "magpie",
    modelId: "group/smart-split",
    thinking: "high",
  });
  assert.doesNotMatch(withoutDefault.markdown, /默认：/);
});

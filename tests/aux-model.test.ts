import assert from "node:assert/strict";
import { test } from "node:test";
import { completeWithAuxFallback, isMagpieRoutingGroup, resolveAuxModel } from "../src/runtime/models.ts";

type FakeModel = { provider: string; id: string };

function fakeRegistry(list: FakeModel[]) {
  return {
    getModel(provider: string, modelId: string): FakeModel | undefined {
      return list.find((m) => m.provider === provider && m.id === modelId);
    },
  };
}

test("resolveAuxModel prefers explicit auxProvider/auxModelId when available", () => {
  const registry = fakeRegistry([
    { provider: "anthropic", id: "claude-sonnet-4-5" },
    { provider: "openai", id: "gpt-4o-mini" },
  ]);
  const chosen = resolveAuxModel(registry, {
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
    auxProvider: "openai",
    auxModelId: "gpt-4o-mini",
  });
  assert.deepEqual(chosen, { provider: "openai", id: "gpt-4o-mini" });
});

test("resolveAuxModel auto-detects fast candidate on active provider when aux is unset", () => {
  const registry = fakeRegistry([
    { provider: "openai", id: "gpt-5" },
    { provider: "openai", id: "gpt-4o-mini" },
  ]);
  const chosen = resolveAuxModel(registry, {
    provider: "openai",
    modelId: "gpt-5",
  });
  assert.deepEqual(chosen, { provider: "openai", id: "gpt-4o-mini" });
});

test("resolveAuxModel falls back to primary model when explicit aux or candidate is missing", () => {
  const registry = fakeRegistry([{ provider: "magpie", id: "vendor/main-model" }]);
  const chosen = resolveAuxModel(registry, {
    provider: "magpie",
    modelId: "vendor/main-model",
    auxProvider: "magpie",
    auxModelId: "vendor/missing-fast",
  });
  assert.deepEqual(chosen, { provider: "magpie", id: "vendor/main-model" });
});

test("completeWithAuxFallback retries on primary model when aux model fails", async () => {
  const primary: FakeModel = { provider: "openai", id: "gpt-5" };
  const aux: FakeModel = { provider: "openai", id: "gpt-4o-mini" };
  const calls: string[] = [];
  const models = {
    getModel(provider: string, modelId: string): FakeModel | undefined {
      return [primary, aux].find((m) => m.provider === provider && m.id === modelId);
    },
    async complete(model: FakeModel): Promise<string> {
      calls.push(model.id);
      if (model.id === aux.id) throw new Error("aux overloaded");
      return "ok-from-primary";
    },
  };
  const result = await completeWithAuxFallback(models, {}, {
    provider: "openai",
    modelId: "gpt-5",
    auxProvider: "openai",
    auxModelId: "gpt-4o-mini",
  });
  assert.equal(result, "ok-from-primary");
  assert.deepEqual(calls, ["gpt-4o-mini", "gpt-5"]);
});

test("isMagpieRoutingGroup recognizes magpie group and auto routing groups", () => {
  assert.equal(isMagpieRoutingGroup("magpie", "group/smart-split"), true);
  assert.equal(isMagpieRoutingGroup("magpie", "auto/glm-5.3-flash"), true);
  assert.equal(isMagpieRoutingGroup("magpie", "vendor/deepseek-v3"), false);
  assert.equal(isMagpieRoutingGroup("openai", "group/smart-split"), false);
});

test("resolveAuxModel auto-detects magpie flash candidates and still prefers explicit auxModelId", () => {
  const registry = fakeRegistry([
    { provider: "magpie", id: "group/smart-split" },
    { provider: "magpie", id: "auto/glm-5.3-flash" },
    { provider: "magpie", id: "vendor/explicit-fast" },
  ]);
  const auto = resolveAuxModel(registry, {
    provider: "magpie",
    modelId: "group/smart-split",
  });
  assert.deepEqual(auto, { provider: "magpie", id: "auto/glm-5.3-flash" });

  const explicit = resolveAuxModel(registry, {
    provider: "magpie",
    modelId: "group/smart-split",
    auxProvider: "magpie",
    auxModelId: "vendor/explicit-fast",
  });
  assert.deepEqual(explicit, { provider: "magpie", id: "vendor/explicit-fast" });
});

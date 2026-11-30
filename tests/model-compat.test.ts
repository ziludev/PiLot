/**
 * The thinking switch has to reach the gateway in the form its backends read.
 *
 * pi-ai's default (`openai`) only sends `reasoning_effort`. Sending the effort alone left the
 * backend thinking at every level, so a turn could not be made cheaper by lowering it — measured
 * on deepseek-flash through the local gateway, the same question cost 48.2s / 7,942 output tokens
 * with thinking on and 5.2s / 779 with `thinking: {type: "disabled"}`. These assertions pin the
 * spelling, and pin that `off` is reachable (a `null` map entry would hide it).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { toModel } from "../src/models.ts";

const gatewayEntry = {
  id: "deepseek/deepseek-flash",
  context_length: 1_000_000,
  max_output_tokens: 8_192,
  reasoning: true,
  reasoning_levels: ["low", "medium", "high"],
  pricing: { prompt: "0.0000001", completion: "0.0000004" },
};

test("a gateway model asks for the thinking switch in the deepseek spelling", () => {
  const model = toModel(gatewayEntry, "http://127.0.0.1:3425/v1");
  assert.equal(model.compat.thinkingFormat, "deepseek");
});

test("off stays selectable, so a turn can actually turn thinking off", () => {
  const model = toModel(gatewayEntry, "http://127.0.0.1:3425/v1");
  assert.ok(getSupportedThinkingLevels(model).includes("off"));
});

test("a model the gateway does not describe still gets the spelling", () => {
  const model = toModel({ id: "vendor/unknown" }, "http://127.0.0.1:3425/v1");
  assert.equal(model.compat.thinkingFormat, "deepseek");
});

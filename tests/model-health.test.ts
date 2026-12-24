import assert from "node:assert/strict";
import { test } from "node:test";

import { healthKey, ModelHealth, modelVerdicts, recordModelOutcome, WARNING_WINDOW_MS, type ModelOutcome } from "../src/runtime/model-health.ts";

/**
 * What the picker is allowed to say about a model. The rule taken from PiBot: bounded recent
 * evidence, never a guess — a warning exists only because a request to that exact provider/model
 * was recorded as failing, and the newest request decides.
 */

const context = {} as never;
const MINUTE = 60_000;

function fakeHarness(store = new Map<string, Record<string, unknown>>()) {
  type Doc = { definition: { kind: string; initial: () => unknown } };
  const kindOf = (doc: Doc) => doc.definition.kind;
  const harness = {
    snapshot: async (doc: Doc) => structuredClone(store.get(kindOf(doc))),
    commit: async (body: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map<string, Record<string, unknown>>();
      const open = (doc: Doc) => {
        if (!pending.has(kindOf(doc))) {
          const base = store.get(kindOf(doc)) ?? (doc.definition.initial() as Record<string, unknown>);
          pending.set(kindOf(doc), structuredClone(base));
        }
        return pending.get(kindOf(doc)) as Record<string, unknown>;
      };
      const result = await body({ doc: async (doc: never) => open(doc) });
      for (const [kind, doc] of pending) store.set(kind, doc);
      return result;
    },
  };
  return { harness: harness as never, store };
}

const outcome = (at: number, ok: boolean, modelId = "deepseek/deepseek-flash", error?: string): ModelOutcome => ({
  provider: "magpie",
  modelId,
  ok,
  at,
  ms: 120,
  source: "probe",
  ...(error === undefined ? {} : { error }),
});

test("the newest request decides: a model that failed and then answered carries no warning", async () => {
  const { harness } = fakeHarness();
  await recordModelOutcome(harness, context, outcome(1_000, false, "deepseek/deepseek-flash", "404 DeepSeek is switched off"));
  await recordModelOutcome(harness, context, outcome(2_000, true));

  const verdicts = await modelVerdicts(harness, context, { now: 3_000 });
  const verdict = verdicts.get(healthKey("magpie", "deepseek/deepseek-flash"));
  assert.equal(verdict?.ok, true);
  assert.equal(verdict?.error, undefined, "the refusal is no longer the current state");
});

test("a refusal is kept with the gateway's own words", async () => {
  const { harness } = fakeHarness();
  await recordModelOutcome(harness, context, outcome(1_000, false, "vendor/model-name", "404 DeepSeek is switched off"));

  const verdict = (await modelVerdicts(harness, context, { now: 2_000 })).get(healthKey("magpie", "vendor/model-name"));
  assert.equal(verdict?.ok, false);
  assert.match(verdict?.error ?? "", /switched off/);
});

test("two models on one provider are separate evidence", async () => {
  const { harness } = fakeHarness();
  await recordModelOutcome(harness, context, outcome(1_000, false, "vendor/model-name"));
  await recordModelOutcome(harness, context, outcome(1_000, true, "sitin-deepseek/deepseek-flash"));

  const verdicts = await modelVerdicts(harness, context, { now: 2_000 });
  assert.equal(verdicts.get(healthKey("magpie", "vendor/model-name"))?.ok, false);
  assert.equal(verdicts.get(healthKey("magpie", "sitin-deepseek/deepseek-flash"))?.ok, true);
});

test("a failure ages out of the window on its own", async () => {
  const { harness } = fakeHarness();
  await recordModelOutcome(harness, context, outcome(1_000, false));

  const stale = await modelVerdicts(harness, context, { now: 1_000 + WARNING_WINDOW_MS + MINUTE });
  assert.equal(stale.size, 0, "yesterday's refusal is not today's warning");
});

test("evidence is bounded: the oldest rows go first", async () => {
  const { harness, store } = fakeHarness();
  for (let index = 0; index < 250; index += 1) {
    await recordModelOutcome(harness, context, { ...outcome(1_000 + index, true), ms: index });
  }
  const doc = store.get(ModelHealth.definition.kind) as { outcomes: ModelOutcome[] };
  assert.equal(doc.outcomes.length, 200);
  assert.equal(doc.outcomes.at(-1)?.ms, 249, "the newest row survived");
});

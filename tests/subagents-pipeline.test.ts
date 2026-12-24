import assert from "node:assert/strict";
import { test } from "node:test";
import { runFeaturePipeline, type FeaturePipelineHost } from "../src/extensions/subagents.ts";

function host(overrides: Partial<FeaturePipelineHost>): FeaturePipelineHost {
  return {
    context: {} as never,
    logTag: "test",
    spec: "shared pipeline",
    stages: [
      { key: "feature-design", role: "designer", title: "设计", step: "①" },
      { key: "feature-implement", role: "implementer", title: "实现", step: "②" },
      { key: "feature-test", role: "tester", title: "测试", step: "③" },
    ],
    ensureChild: async () => {
      throw new Error("memoized stage must not spawn a child");
    },
    child: async () => undefined,
    memo: async () => undefined,
    remember: async () => {},
    commit: async () => {},
    requestId: () => "req",
    output: () => {},
    ...overrides,
  };
}

test("shared feature pipeline replays memoized stages without spawning children", async () => {
  const memo = new Map<string, unknown>([
    ["stage:feature-design", "design text"],
    ["gate:feature-design", { ok: true, lines: [] }],
  ]);
  let spawned = 0;
  const result = await runFeaturePipeline(
    host({
      stages: [{ key: "feature-design", role: "designer", title: "设计", step: "①" }],
      ensureChild: async () => {
        spawned += 1;
        return 1;
      },
      memo: async (name) => memo.get(name),
    }),
  );
  assert.equal(spawned, 0);
  assert.equal(result.outputs["feature-design"], "design text");
  assert.deepEqual(result.gates["feature-design"], { ok: true, lines: [] });
  assert.equal(result.results[0]?.memoized, true);
  assert.equal(result.failedAt, undefined);
});

test("shared feature pipeline stops at the first failing stage", async () => {
  const started: string[] = [];
  const result = await runFeaturePipeline(
    host({
      ensureChild: async () => {
        throw new Error("boom");
      },
      stageStart: (stage) => started.push(stage.key),
    }),
  );
  assert.deepEqual(started, ["feature-design"]);
  assert.equal(result.failedAt, "feature-design");
  assert.match(result.failedError ?? "", /designer: boom/);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]?.ok, false);
});

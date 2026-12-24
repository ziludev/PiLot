import test from "node:test";
import assert from "node:assert/strict";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { resolveCacheRetention, supportsLongCache, withCacheRetention } from "../src/runtime/cache-retention.ts";

const makeModel = (overrides: Record<string, unknown> = {}): Model<Api> =>
  ({
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 8192,
    ...overrides,
  }) as unknown as Model<Api>;

test("resolveCacheRetention picks long for interactive long-cache models and short for one-offs", () => {
  const longModel = makeModel({ promptCache: { long: { ttlMs: 86_400_000 } } });
  const compatDisabled = makeModel({
    promptCache: { long: { ttlMs: 86_400_000 } },
    compat: { supportsLongCacheRetention: false },
  });
  const shortOnlyModel = makeModel();

  assert.equal(supportsLongCache(longModel), true);
  assert.equal(supportsLongCache(compatDisabled), false);
  assert.equal(supportsLongCache(shortOnlyModel), false);

  assert.equal(resolveCacheRetention(longModel, "stream"), "long");
  assert.equal(resolveCacheRetention(longModel, "complete"), "short");
  assert.equal(resolveCacheRetention(compatDisabled, "stream"), "short");
  assert.equal(resolveCacheRetention(shortOnlyModel, "stream"), "short");
  assert.equal(resolveCacheRetention(longModel, "complete", "none"), "none");
});

test("withCacheRetention injects cacheRetention into streamSimple and complete", async () => {
  const seen: Array<{ method: string; cacheRetention: unknown }> = [];
  const fakeModels = {
    streamSimple: (_m: Model<Api>, _c: unknown, opts?: SimpleStreamOptions) => {
      seen.push({ method: "streamSimple", cacheRetention: opts?.cacheRetention });
      return {} as never;
    },
    complete: async (_m: Model<Api>, _c: unknown, opts?: SimpleStreamOptions) => {
      seen.push({ method: "complete", cacheRetention: opts?.cacheRetention });
      return {} as never;
    },
  } as unknown as MutableModels;

  const wrapped = withCacheRetention(fakeModels);
  const longModel = makeModel({ promptCache: { long: { ttlMs: 86_400_000 } } });

  wrapped.streamSimple(longModel, { messages: [] });
  await wrapped.complete(longModel, { messages: [] });

  assert.deepEqual(seen, [
    { method: "streamSimple", cacheRetention: "long" },
    { method: "complete", cacheRetention: "short" },
  ]);
});

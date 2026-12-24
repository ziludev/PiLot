import assert from "node:assert/strict";
import { test } from "node:test";

import { probeModel } from "../src/runtime/model-probe.ts";
import { config } from "../src/config.ts";

/**
 * The check that runs before a switch. What matters is that it is a real request to the real
 * endpoint — a catalogue lookup is what let a switched-off backend through on 2026-12-08 — and that
 * a refusal comes back with the gateway's words, not a generic "failed".
 */

type Seen = { url: string; body: Record<string, unknown>; authorization: string | undefined };

function stubFetch(response: () => Response): { fetch: typeof fetch; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      authorization: headers["authorization"] as string | undefined,
    });
    return response();
  }) as unknown as typeof fetch;
  return { fetch, calls };
}

test("a serving model is probed with one token, not with the whole prompt", async () => {
  const { fetch, calls } = stubFetch(() => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
  const result = await probeModel({ provider: "magpie", modelId: "sitin-deepseek/deepseek-flash" }, { fetch });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, undefined);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/chat\/completions$/);
  assert.equal(calls[0]!.body.model, "sitin-deepseek/deepseek-flash");
  assert.equal(calls[0]!.body.max_tokens, 1, "the cheapest request that still proves the model answers");
  assert.equal(calls[0]!.body.stream, false);
  // Thinking on would spend the allowance before saying anything and take half a minute.
  assert.deepEqual(calls[0]!.body.thinking, { type: "disabled" });
  assert.equal(calls[0]!.authorization, `Bearer ${config.magpie.apiKey}`, "the gateway's own key, not a placeholder");
});

test("a listed-but-switched-off model comes back refused, with the gateway's reason", async () => {
  const { fetch } = stubFetch(
    () => new Response(JSON.stringify({ error: { message: "DeepSeek is switched off" } }), { status: 404 }),
  );
  const result = await probeModel({ provider: "magpie", modelId: "vendor/model-name" }, { fetch });

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /^404 /);
  assert.match(result.error ?? "", /switched off/, "the person who pressed the button needs the real reason");
});

test("an unreachable gateway is a failure, not a silent pass", async () => {
  const fetch = (async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:3425");
  }) as unknown as typeof fetch;
  const result = await probeModel({ provider: "magpie", modelId: "x/y" }, { fetch });

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /ECONNREFUSED/);
});

test("a provider this file has no endpoint for is skipped instead of guessed", async () => {
  const { fetch, calls } = stubFetch(() => new Response("{}", { status: 200 }));
  const result = await probeModel({ provider: "anthropic", modelId: "claude" }, { fetch });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(calls.length, 0, "no request, no invented verdict");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { DEFAULT_TIMEOUT_SECONDS, createBashToolProxy, longPollSeconds, refuseCommand } from "../src/toolbox/tools/bash.ts";

/**
 * The agent's standing instructions are a budget, not a wish list.
 *
 * Everything a check can hold lives in the tool that enforces it (bash's default timeout, its
 * refusal to poll, its refusal to page with sed, its refusal to send `@file` to glab), so the
 * prompt only carries what cannot be enforced. These tests keep both halves from drifting back:
 * the prompt is capped, and the phrases that used to describe the guards may not return.
 */

const root = resolve(import.meta.dirname, "..");
const personal = readFileSync(join(root, "src/extensions/personal.ts"), "utf8");
const identity = /const IDENTITY = `([\s\S]*?)`;/.exec(personal)?.[1] ?? "";

test("the standing instructions stay under the budget", () => {
  const bytes = Buffer.byteLength(identity);
  assert.ok(bytes > 0, "IDENTITY was not found");
  // 4258 bytes at the 2026-12-04 audit, 2063 after moving four rules into the bash tool. The cap
  // only goes down: a new line has to replace one, or be enforced by code instead.
  assert.ok(bytes <= 2000, `IDENTITY grew to ${bytes} bytes (cap 2000): enforce it in code or cut a line`);
});

test("the prompt does not restate what a tool or the guard already does", () => {
  const restatements: Array<[RegExp, string]> = [
    [/\bremind\b/, "the remind tool carries its own schedule semantics"],
    [/被拦下来问/, "the approval gate already explains itself when it asks"],
    [/不用搜/, "the delegation tools are registered, not discovered"],
    [/sed -n/, "refuseCommand() now answers shell paging with the read call"],
    [/60 秒内/, "DEFAULT_TIMEOUT_SECONDS enforces the window"],
    [/@\/tmp\//, "refuseCommand() now answers @file with the inline form"],
  ];
  for (const [pattern, why] of restatements) {
    assert.ok(!pattern.test(identity), `IDENTITY restates ${pattern}: ${why}`);
  }
});

test("a long sleep loop is refused with the total it would have waited", () => {
  assert.equal(longPollSeconds("for i in $(seq 1 16); do sleep 30; done"), 480);
  assert.equal(longPollSeconds("while true; do sleep 70; curl -s localhost:8787; done"), 70);
  // Under the default window, and a plain sleep followed by work, are both fine.
  assert.equal(longPollSeconds("for i in $(seq 1 3); do sleep 5; done"), undefined);
  assert.equal(longPollSeconds("sleep 2 && curl -s localhost:8787/api/state"), undefined);
  assert.equal(longPollSeconds("npm test"), undefined);
});

test("paging with sed is answered with the read call", () => {
  const refusal = refuseCommand("sed -n '1,80p' src/extensions/personal.ts");
  assert.match(refusal ?? "", /read tool/);
  assert.match(refusal ?? "", /src\/extensions\/personal\.ts/);
  // Piped counts too: the read tool reaches the same file and the tail of the pipe is not a reason
  // to pay one round trip per fifty lines.
  assert.match(refuseCommand("sed -n '1,5p' /var/log/system.log | grep -i err") ?? "", /read tool/);
  assert.equal(refuseCommand("grep -rn export src | head -5"), undefined);
});

test("@file is refused for glab, allowed for curl", () => {
  assert.ok(refuseCommand('glab mr note 12 -f body=@/tmp/r2.md')?.includes("$(cat /tmp/r2.md)"));
  assert.equal(refuseCommand('curl -d @/tmp/body.json https://example.com'), undefined);
});

test("an unspecified timeout becomes the default window", async () => {
  const seen: Array<{ command: string; timeout?: number }> = [];
  const toolbox = {
    call: async (_tool: string, args: { command: string; timeout?: number }) => {
      seen.push(args);
      return { result: { exitCode: 0 } };
    },
  };
  const tool = createBashToolProxy(toolbox as never);
  const api = {
    conversationId: 1,
    env: { cwd: root },
    output: () => {},
    retainedOutput: () => ({ text: "", truncated: false }),
    diagnostic: () => {},
  };
  const context = { abortSignal: new AbortController().signal };
  await (tool.execute as Function)({ command: "true" }, api, context);
  assert.deepEqual(seen, [{ command: "true", timeout: DEFAULT_TIMEOUT_SECONDS }]);
});

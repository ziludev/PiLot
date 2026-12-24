import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkFeedback, checkGuardExtension, checkOnYield, checkScriptIn, runCheck } from "../src/extensions/check-guard.ts";
import { setRuntimeRef } from "../src/runtime-ref.ts";
import { turnEnded, turnStarted } from "../src/extensions/turn-lifecycle.ts";

async function project(script?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pilot-check-"));
  if (script !== undefined) {
    await mkdir(join(dir, "scripts"), { recursive: true });
    await writeFile(join(dir, "scripts/check.sh"), script);
  }
  return dir;
}

test("only a checkout that ships scripts/check.sh has a gate", async () => {
  assert.equal(checkScriptIn(await project()), undefined);
  const dir = await project("#!/usr/bin/env bash\nexit 0\n");
  assert.equal(checkScriptIn(dir), join(dir, "scripts/check.sh"));
});

test("runCheck reports pass, failure output and exit code", async () => {
  const pass = await project("#!/usr/bin/env bash\necho ok\nexit 0\n");
  const ok = await runCheck(join(pass, "scripts/check.sh"), pass);
  assert.equal(ok.ok, true);
  assert.match(ok.output, /ok/);

  const fail = await project("#!/usr/bin/env bash\necho boom >&2\nexit 2\n");
  const bad = await runCheck(join(fail, "scripts/check.sh"), fail, 5_000);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 2);
  assert.match(bad.output, /boom/);
});

test("a timeout is a failure, not a hook crash", async () => {
  const slow = await project("#!/usr/bin/env bash\nsleep 2\necho late\n");
  const out = await runCheck(join(slow, "scripts/check.sh"), slow, 100);
  assert.equal(out.ok, false);
  assert.equal(out.timedOut, true);
});

test("feedback names the attempt and keeps the tail", () => {
  const text = checkFeedback(2, 3, { ok: false, output: "A".repeat(5000) + "TAIL", code: 1, timedOut: false });
  assert.match(text, /2\/3/);
  assert.match(text, /TAIL$/);
  assert.ok(text.length < 4200);
});

test("onYield asks for a check only after an edit, and stops after three attempts", async () => {
  const dir = await project("#!/usr/bin/env bash\nexit 1\n");
  setRuntimeRef({ cwdOf: async () => dir } as never);
  const conversationId = 9901 as never;
  const api = { conversationId };
  try {
    turnStarted(9901);
    assert.equal(await checkOnYield(api), undefined, "no edit yet: no gate");
    const afterTool = checkGuardExtension.hooks[0]?.handlers as { afterTool: (call: unknown, result: unknown, api: unknown) => unknown };
    afterTool.afterTool({ name: "edit" }, undefined, { conversationId });
    for (const attempt of [1, 2, 3]) {
      const decision = await checkOnYield(api);
      assert.equal(decision?.kind, "tasks");
      assert.equal((decision?.tasks[0]?.input as { attempt: number }).attempt, attempt);
    }
    assert.equal(await checkOnYield(api), undefined, "fourth attempt is let through");
  } finally {
    turnEnded(9901);
    setRuntimeRef(undefined as never);
  }
});

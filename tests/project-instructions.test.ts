import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectInstructions, renderInstructions } from "../src/extensions/project-instructions.ts";

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pilot-instr-"));
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

test("finds AGENTS.md while walking up from a subdirectory", async () => {
  const root = await tree({ "AGENTS.md": "root rules\n", "packages/app/index.ts": "" });
  const files = await collectInstructions(join(root, "packages/app"));
  const mine = files.filter((file) => file.path.startsWith(root));
  assert.equal(mine.length, 1);
  assert.match(mine[0]?.body ?? "", /root rules/);
});

test("a CLAUDE.md pointer to AGENTS.md does not duplicate the same file", async () => {
  const root = await tree({ "AGENTS.md": "only once", "CLAUDE.md": "@AGENTS.md\n" });
  const files = await collectInstructions(root);
  const mine = files.filter((file) => file.path.startsWith(root));
  assert.equal(mine.length, 1);
  assert.equal(mine[0]?.path, join(root, "AGENTS.md"));
  assert.equal(mine[0]?.body.trim(), "only once");
});

test("relative and multi-level imports are expanded once", async () => {
  const root = await tree({
    "CLAUDE.md": "@docs/rules.md\n",
    "docs/rules.md": "rule body\n@../shared.md\n",
    "shared.md": "shared body\n",
  });
  const files = await collectInstructions(root);
  const mine = files.filter((file) => file.path.startsWith(root));
  assert.equal(mine.length, 1);
  assert.match(mine[0]?.body ?? "", /rule body/);
  assert.match(mine[0]?.body ?? "", /shared body/);
});

test("oversized files and totals are truncated with a note", async () => {
  const root = await tree({ "AGENTS.md": "x".repeat(30_000) });
  const text = await renderInstructions(root);
  assert.ok(text !== undefined);
  assert.match(text, /已截断/);
  assert.ok(text.length < 30_000);
});

test("no instruction file means no section", async () => {
  const root = await tree({ "README.md": "hello" });
  assert.equal(await renderInstructions(root), undefined);
});

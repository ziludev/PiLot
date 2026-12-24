import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalReason, hardSecretPath } from "../src/extensions/approval.ts";

test("secret paths from the global deny list are not readable, even by the owner", () => {
  for (const path of [".env", "/work/.env.local", "~/.ssh/id_rsa", "~/.aws/credentials", "/proj/secrets/db", "~/.claude.json", "~/.claude/settings.json", "~/.zsh_history"]) {
    assert.equal(hardSecretPath(path), true, path);
  }
  for (const path of ["src/app.ts", "/work/package.json", "docs/env.md", "~/.claude/skills/x/SKILL.md"]) {
    assert.equal(hardSecretPath(path), false, path);
  }
});

test("git branch -D asks for a card like the other destructive git commands", () => {
  assert.equal(approvalReason("bash", { command: "git branch -D feature/x" })?.key, "branch-delete");
  assert.equal(approvalReason("bash", { command: "git branch -d feature/x" }), undefined);
});

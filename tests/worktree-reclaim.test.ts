import assert from "node:assert/strict";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ensureWorktree, reclaimWorktrees, worktreePaths } from "../src/git/worktree.ts";

const run = promisify(execFile);

/** A repo with one commit on main: what every `ensureWorktree` here branches from. */
async function scratchRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-reclaim-"));
  await run("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await run("git", ["config", "user.email", "test@local"], { cwd: dir });
  await run("git", ["config", "user.name", "test"], { cwd: dir });
  await writeFile(join(dir, "kept.txt"), "one\n");
  await run("git", ["add", "."], { cwd: dir });
  await run("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

/** A checkout that must exist: every test below is about what happens to it. */
async function checkout(repo: string, conversationId: number, branch?: string) {
  const made = await ensureWorktree(repo, conversationId, undefined, branch);
  assert.equal(made.status, "ok");
  if (made.status !== "ok") throw new Error("unreachable");
  return made;
}

async function gone(repo: string, conversationId: number): Promise<boolean> {
  const list = await run("git", ["-C", repo, "worktree", "list", "--porcelain"]);
  return !list.stdout.includes(worktreePaths(repo, conversationId).dir);
}

/**
 * The sweep exists because nothing deletes a checkout on purpose: storage gets reset or
 * migrated and `.worktrees` outlives the conversations that owned it. What it must never
 * do is take work with it, so the only thing it removes is a branch the base already has.
 */
test("reclaimWorktrees drops a checkout whose conversation is gone", async () => {
  const repo = await scratchRepo();
  await checkout(repo, 5);

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(
    result.removed.map((item) => item.conversationId),
    [5],
  );
  assert.equal(existsSync(worktreePaths(repo, 5).dir), false);
  // The registration goes too, or `git worktree list` keeps pointing at a dead path.
  assert.equal(await gone(repo, 5), true);
  const branches = await run("git", ["-C", repo, "branch", "--list", worktreePaths(repo, 5).branch]);
  assert.equal(branches.stdout.trim(), "");
});

test("reclaimWorktrees keeps an orphan whose commits are not merged", async () => {
  const repo = await scratchRepo();
  const target = await checkout(repo, 6);
  // The only copy of this commit is the worktree about to be considered orphaned.
  await writeFile(join(target.dir, "work.txt"), "unsaved idea\n");
  await run("git", ["add", "."], { cwd: target.dir });
  await run("git", ["commit", "-qm", "wip"], { cwd: target.dir });

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(result.removed, []);
  assert.equal(result.kept[0]?.conversationId, 6);
  assert.equal(result.kept[0]?.reason, "unmerged");
  assert.equal(existsSync(target.dir), true);
});

test("reclaimWorktrees keeps an orphan with uncommitted files", async () => {
  const repo = await scratchRepo();
  const target = await checkout(repo, 7);
  await writeFile(join(target.dir, "notes.txt"), "still typing\n");

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(result.removed, []);
  assert.equal(result.kept[0]?.reason, "dirty");
  assert.equal(existsSync(target.dir), true);
});

test("reclaimWorktrees leaves live conversations alone", async () => {
  const repo = await scratchRepo();
  const target = await checkout(repo, 8);

  const result = await reclaimWorktrees(repo, new Set([8]));
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, []);
  assert.equal(existsSync(target.dir), true);
});

test("reclaimWorktrees does nothing when the base branch has no name", async () => {
  const repo = await scratchRepo();
  const target = await checkout(repo, 9);
  // Detached HEAD: "HEAD..agent/conv-9" is not a range, so nothing can be called merged.
  await run("git", ["checkout", "-q", "--detach"], { cwd: repo });

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.equal(result.skipped, "no-base");
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(target.dir), true);
});

/** A repo that carries a submodule, as the work repos do: git refuses to remove these outright. */
async function repoWithSubmodule(): Promise<string> {
  const inner = await scratchRepo();
  const outer = await scratchRepo();
  await run("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "inner"], { cwd: outer });
  await run("git", ["commit", "-qm", "add submodule"], { cwd: outer });
  return outer;
}

test("reclaimWorktrees drops a merged checkout even though git refuses on submodules", async () => {
  const repo = await repoWithSubmodule();
  const target = await checkout(repo, 20);
  // A worktree starts with its submodule empty; git only refuses once it is checked out there.
  await run("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"], { cwd: target.dir });
  // Plain `git worktree remove` says "cannot move or remove a working tree containing submodules";
  // that refusal is about layout, not about whether the work is safe to drop.
  const refused = await run("git", ["worktree", "remove", target.dir], { cwd: repo }).then(
    () => false,
    () => true,
  );
  assert.equal(refused, true);

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(
    result.removed.map((item) => item.conversationId),
    [20],
  );
  assert.equal(existsSync(target.dir), false);
});

test("reclaimWorktrees keeps a checkout whose submodule has untracked files", async () => {
  const repo = await repoWithSubmodule();
  const target = await checkout(repo, 21);
  await run("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"], { cwd: target.dir });
  // The parent's own status says nothing about this file; only the submodule knows.
  await writeFile(join(target.dir, "inner", "draft.txt"), "not committed\n");

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(result.removed, []);
  assert.equal(result.kept[0]?.conversationId, 21);
  assert.equal(result.kept[0]?.reason, "dirty");
  assert.equal(existsSync(target.dir), true);
});

test("the live set comes from the store, not from what is open", async () => {
  const { liveConversationIds } = await import("../src/core/conversations.ts");
  const dir = await mkdtemp(join(tmpdir(), "agent-ids-"));
  const dbPath = join(dir, "agent.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("create table conversations (id integer primary key, record text not null)");
  db.exec("insert into conversations (id, record) values (7, '{}'), (22603, '{}')");
  db.close();

  // 22603 is the one that matters: it is a conversation started from the desktop client. It is on
  // no Feishu chat and has no open window, and a sweep that asked either would have dropped its
  // checkout while the agent was still working in it.
  assert.deepEqual([...(liveConversationIds(dbPath) ?? [])].sort((a, b) => a - b), [7, 22603]);
});

test("an unreadable store answers nothing, not 'no conversations'", async () => {
  const { liveConversationIds } = await import("../src/core/conversations.ts");
  const dir = await mkdtemp(join(tmpdir(), "agent-ids-"));
  // An empty answer would mean "every conversation is gone", which is the one wrong answer that
  // turns into deleting every checkout on disk.
  assert.equal(liveConversationIds(join(dir, "missing.sqlite")), undefined);
});

test("reclaimWorktrees prunes clean live worktrees idle past idleDays, unless busy or dirty", async () => {
  const repo = await scratchRepo();
  const cleanIdle = await checkout(repo, 30);
  const busyIdle = await checkout(repo, 31);
  const dirtyIdle = await checkout(repo, 32);
  await writeFile(join(dirtyIdle.dir, "draft.txt"), "keep me\n");

  const live = new Set([30, 31, 32]);
  const busy = new Set([31]);
  // Simulate 10 days in the future so all three pass the 7-day idle threshold.
  const futureMs = Date.now() + 10 * 86_400_000;
  const result = await reclaimWorktrees(repo, live, { idleDays: 7, nowMs: futureMs, busy });

  assert.deepEqual(
    result.removed.map((r) => r.conversationId),
    [30],
  );
  assert.equal(existsSync(cleanIdle.dir), false);
  assert.equal(existsSync(busyIdle.dir), true);
  assert.equal(existsSync(dirtyIdle.dir), true);
  assert.equal(result.kept.some((k) => k.conversationId === 32 && k.reason === "dirty"), true);
});

test("reclaimWorktrees drops an orphan on a branch a person named", async () => {
  const repo = await scratchRepo();
  // `setBranchName` moved this chat onto its own name. Derived from the id, the branch would
  // not resolve, `rev-list` would fail, and the checkout would be kept forever as "unknown".
  const target = await checkout(repo, 50, "feat/named");

  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(result.removed, [{ conversationId: 50, branch: "feat/named" }]);
  assert.equal(existsSync(target.dir), false);
  const branches = await run("git", ["-C", repo, "branch", "--list", "feat/named"]);
  assert.equal(branches.stdout.trim(), "");
});

test("an adopted checkout is reclaimed once its conversation is gone", async () => {
  const repo = await scratchRepo();
  // What `adoptWorktree` binds: a directory whose name carries no conversation id.
  const dir = join(repo, ".worktrees", "manual");
  await run("git", ["worktree", "add", "-b", "feat/manual", dir, "main"], { cwd: repo });

  const result = await reclaimWorktrees(repo, new Set<number>(), { ownerOf: async (candidate) => (candidate === dir ? 77 : undefined) });
  assert.deepEqual(
    result.removed.map((item) => item.conversationId),
    [77],
  );
  assert.equal(result.removed[0]?.branch, "feat/manual");
  assert.equal(existsSync(dir), false);
});

test("a checkout nobody claims is left alone", async () => {
  const repo = await scratchRepo();
  const dir = join(repo, ".worktrees", "manual");
  await run("git", ["worktree", "add", "-b", "feat/manual", dir, "main"], { cwd: repo });

  // No owner means no proof that the work is abandoned, so the sweep does not look at it.
  const result = await reclaimWorktrees(repo, new Set<number>());
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, []);
  assert.equal(existsSync(dir), true);
});

test("a commit counts as activity even when the checkout's own timestamps are old", async () => {
  const repo = await scratchRepo();
  const target = await checkout(repo, 40);
  await writeFile(join(target.dir, "work.txt"), "done\n");
  await run("git", ["add", "."], { cwd: target.dir });
  await run("git", ["commit", "-qm", "work"], { cwd: target.dir });
  // A commit writes inside .git; neither the directory nor the .git file it points at moves.
  const old = new Date(Date.now() - 30 * 86_400_000);
  await utimes(target.dir, old, old);
  await utimes(join(target.dir, ".git"), old, old);

  const result = await reclaimWorktrees(repo, new Set([40]), { idleDays: 7, nowMs: Date.now() });
  // Still live and evidently worked in, so the sweep never weighed its commits at all.
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, []);
  assert.equal(existsSync(target.dir), true);
});

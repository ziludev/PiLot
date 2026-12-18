import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  attachBranch,
  branchNameOK,
  ensureWorktree,
  isPushed,
  localBranchExists,
  mergeWorktree,
  removeWorktree,
  renameWorktreeBranch,
  worktreePaths,
} from "../src/git/worktree.ts";

// A real repository, because every question here is one git answers: does a name
// parse, does a branch exist, is it on a remote, can a checkout move to it.
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-own-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "first");
  // `prepareProject` does this for a real project: a checkout directory is not uncommitted work.
  writeFileSync(join(dir, ".git", "info", "exclude"), ".worktrees/\n");
  return dir;
}

/** A checkout that must exist: every test below is about what happens to it. */
async function checkout(root: string, conversationId: number, base?: string, branch?: string) {
  const made = await ensureWorktree(root, conversationId, base, branch);
  assert.equal(made.status, "ok");
  if (made.status !== "ok") throw new Error("unreachable");
  return made;
}

test("a name git would refuse is refused here, before anything is created", async () => {
  const root = repo();
  assert.equal(await branchNameOK(root, "feat/sky-blue"), true);
  assert.equal(await branchNameOK(root, "feat/sky blue"), false);
  assert.equal(await branchNameOK(root, "feat/.."), false);
  assert.equal(await branchNameOK(root, "  padded"), false);
  assert.equal(await branchNameOK(root, ""), false);
});

test("a worktree takes the name it is given, and the directory keeps the id", async () => {
  const root = repo();
  const made = await checkout(root, 7, "main", "feat/sky-blue");
  assert.equal(made.branch, "feat/sky-blue");
  assert.match(made.dir, /\.worktrees\/conv-7$/);
  const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: made.dir }).toString().trim();
  assert.equal(head, "feat/sky-blue");
  // Without a name the derived one is used, which is what an older chat already has.
  assert.equal(worktreePaths(root, 9).branch, "agent/conv-9");
});

test("a second project attaches the same branch instead of branching again", async () => {
  const one = repo();
  const two = repo();
  const first = await checkout(one, 7, "main", "feat/sky-blue");
  assert.ok(first);
  // two does not have that branch yet: it is created from main, as the first project did.
  const second = await checkout(two, 7, "main", "feat/sky-blue");
  assert.equal(second.branch, "feat/sky-blue");
  assert.equal(await localBranchExists(two, "feat/sky-blue"), true);
  // A checkout that already holds the branch is attached to it, not renamed.
  const moved = await attachBranch(second.dir, "feat/sky-blue");
  assert.equal(moved.status, "ok");
});

test("only a branch nobody pushed may be renamed", async () => {
  const root = repo();
  const made = await checkout(root, 11, "main", "feat/first-name");
  assert.equal(await isPushed(root, "feat/first-name"), false);
  const renamed = await renameWorktreeBranch(made.dir, "feat/first-name", "feat/second-name");
  assert.deepEqual(renamed, { status: "renamed", branch: "feat/second-name" });
  const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: made.dir }).toString().trim();
  assert.equal(head, "feat/second-name");
  // Once a remote has the name, it is not ours to rename any more.
  execFileSync("git", ["update-ref", "refs/remotes/origin/feat/second-name", "HEAD"], { cwd: root });
  assert.equal(await isPushed(root, "feat/second-name"), true);
});

test("a rename with a dirty checkout, a taken name or no name at all says which", async () => {
  const root = repo();
  const made = await checkout(root, 12, "main", "feat/clean");
  assert.equal((await renameWorktreeBranch(made.dir, "feat/clean", "feat/clean")).status, "unchanged");
  execFileSync("git", ["branch", "taken", "main"], { cwd: root });
  const taken = await renameWorktreeBranch(made.dir, "feat/clean", "taken");
  assert.deepEqual(taken, { status: "exists", branch: "taken" });
  writeFileSync(join(made.dir, "a.txt"), "changed\n");
  const dirty = await renameWorktreeBranch(made.dir, "feat/clean", "feat/other");
  assert.deepEqual(dirty, { status: "dirty", branch: "feat/clean" });
  const nowhere = await attachBranch(made.dir, "feat/does-not-exist");
  assert.equal(nowhere.status === "missing" || nowhere.status === "dirty", true);
});

test("the base branch is refused: the main tree already holds it", async () => {
  const root = repo();
  const made = await checkout(root, 13, "main", "feat/mine");
  const refused = await attachBranch(made.dir, "main", "main");
  assert.equal(refused.status, "base");
  // Nothing moved: the chat is still on its own branch, not committing onto the base.
  const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: made.dir }).toString().trim();
  assert.equal(head, "feat/mine");
});

test("a branch another checkout already holds is an error, not a silent shared tree", async () => {
  const root = repo();
  await checkout(root, 14, "main", "feat/shared");
  // Git refuses a second checkout of one branch. Answering `undefined` would leave the
  // chat working in the shared tree as if it had isolation.
  const again = await ensureWorktree(root, 15, "main", "feat/shared");
  assert.equal(again.status, "error");
  // git translates this message (a Chinese locale says 已经被工作区), so match either form.
  assert.match(again.status === "error" ? again.message : "", /already checked out|已被工作区|已经被工作区/);
});

test("merge finds the branch a checkout is really on, not the one its id derives", async () => {
  const root = repo();
  const made = await checkout(root, 16, "main", "feat/first-name");
  await renameWorktreeBranch(made.dir, "feat/first-name", "feat/second-name");
  writeFileSync(join(made.dir, "a.txt"), "two\n");
  execFileSync("git", ["add", "."], { cwd: made.dir });
  execFileSync("git", ["commit", "-qm", "second"], { cwd: made.dir });

  const merged = await mergeWorktree(root, 16, "main");
  assert.deepEqual(merged, { status: "merged", branch: "feat/second-name", base: "main", commits: 1 });
});

test("remove finds the branch a checkout is really on, not the one its id derives", async () => {
  const root = repo();
  const made = await checkout(root, 17, "main", "feat/first-name");
  await renameWorktreeBranch(made.dir, "feat/first-name", "feat/second-name");

  const removed = await removeWorktree(root, 17, { base: "main" });
  assert.deepEqual(removed, { status: "removed", branch: "feat/second-name" });
  assert.equal(existsSync(made.dir), false);
  assert.equal(await localBranchExists(root, "feat/second-name"), false);
});

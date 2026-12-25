import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { log, logError } from "../log.ts";

const run = promisify(execFile);

type Worktree = { dir: string; branch: string };

/**
 * One git worktree and branch per conversation: parallel sessions stop stepping on
 * each other, and the main tree stays clean until something is merged. This is the
 * isolation model ThinkRail uses (a workspace is a worktree).
 */
export function worktreePaths(repoRoot: string, conversationId: number, branch?: string): Worktree {
  return {
    dir: join(repoRoot, ".worktrees", `conv-${conversationId}`),
    // A person-named branch wins over the derived one: one requirement, one name,
    // across every project the chat touches. The directory keeps the chat's id so
    // renaming a branch never moves a checkout out from under the agent.
    branch: branch !== undefined && branch.length > 0 ? branch : `agent/conv-${conversationId}`,
  };
}

/** Whether a name is a branch git would accept, so a typo is caught before it is used. */
export async function branchNameOK(repoRoot: string, name: string): Promise<boolean> {
  if (name.trim().length === 0 || name !== name.trim()) return false;
  try {
    await git(repoRoot, ["check-ref-format", "--branch", name]);
    return true;
  } catch {
    return false;
  }
}

/** Whether the branch exists in this repository already, here or in another worktree. */
export async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  const known = await git(repoRoot, ["branch", "--list", branch]).catch((error: unknown) => {
    logError("worktree", `could not check branch ${branch}`, error);
    return "";
  });
  return known.trim().length > 0;
}

/** Whether the branch already exists on a remote, which makes renaming unsafe. */
export async function isPushed(repoRoot: string, branch: string): Promise<boolean> {
  const refs = await git(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/remotes"]).catch((error: unknown) => {
    logError("worktree", "could not list remote refs", error);
    return "";
  });
  const names = refs
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.slice(line.indexOf("/") + 1));
  return names.includes(branch);
}

export type RenameResult =
  | { status: "renamed"; branch: string }
  | { status: "unchanged"; branch: string }
  | { status: "invalid"; branch: string }
  | { status: "pushed"; branch: string }
  | { status: "exists"; branch: string }
  | { status: "dirty"; branch: string }
  | { status: "error"; message: string };

/**
 * Renames the branch a checkout is on. Only a branch that was never pushed may be
 * renamed: a pushed one is already a name other people and pipelines know, and a
 * rename would fork it into two.
 */
export async function renameWorktreeBranch(worktree: string, from: string, to: string): Promise<RenameResult> {
  try {
    if (from === to) return { status: "unchanged", branch: to };
    if (worktree.length === 0) return { status: "error", message: "no checkout" };
    const known = await git(worktree, ["branch", "--list", to]).catch((error: unknown) => {
      logError("worktree", `could not check target branch ${to}`, error);
      return "";
    });
    if (known.trim().length > 0) return { status: "exists", branch: to };
    const dirt = await git(worktree, ["status", "--porcelain"]).catch((error: unknown) => {
      logError("worktree", "could not read worktree status before rename", error);
      return "";
    });
    if (dirt.trim().length > 0) return { status: "dirty", branch: from };
    await git(worktree, ["branch", "-m", to]);
    log("worktree", "renamed", { from, to });
    return { status: "renamed", branch: to };
  } catch (error) {
    logError("worktree", `could not rename ${from} to ${to}`, error);
    return { status: "error", message: (error as Error).message };
  }
}

/**
 * Points a checkout at a branch that already exists, which is how a named branch is
 * shared: the second project's worktree attaches instead of branching again.
 *
 * The base branch is refused: the main tree already holds it, and git would either
 * refuse the checkout or leave the chat committing straight onto the base.
 */
export async function attachBranch(
  worktree: string,
  branch: string,
  base?: string,
): Promise<{ status: "ok" | "dirty" | "missing" | "base" | "error"; message?: string }> {
  try {
    if (base !== undefined && base.length > 0 && branch === base) {
      return { status: "base", message: `${branch} is the base branch` };
    }
    const dirt = await git(worktree, ["status", "--porcelain"]).catch((error: unknown) => {
      logError("worktree", "could not read worktree status before attach", error);
      return "";
    });
    if (dirt.trim().length > 0) return { status: "dirty" };
    await git(worktree, ["checkout", branch]);
    log("worktree", "attached", { dir: worktree, branch });
    return { status: "ok" };
  } catch (error) {
    const said = (error as Error).message;
    if (/did not match|unknown revision|pathspec/i.test(said)) return { status: "missing", message: said.slice(0, 200) };
    return { status: "error", message: said.slice(0, 200) };
  }
}

async function git(repoRoot: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repoRoot, ...args], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

/**
 * The branch a checkout is really on. Everything that removes, merges or reclaims a
 * checkout has to ask the checkout, not the name derived from the conversation id:
 * a chat may have been given a branch, or renamed the one it had, and a stale name
 * turns into "no such branch" instead of a merge.
 */
export async function branchIn(dir: string, fallback: string): Promise<string> {
  const real = (
    await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch((error: unknown) => {
      logError("worktree", "could not read checked-out branch", error);
      return "";
    })
  ).trim();
  return real.length > 0 && real !== "HEAD" ? real : fallback;
}

export type EnsureResult =
  | { status: "ok"; dir: string; branch: string }
  /** Not a git repository: there is nothing to isolate, and the caller keeps the shared tree. */
  | { status: "no-git" }
  /** Git refused. Falling back to the shared tree silently would hide a lost isolation. */
  | { status: "error"; message: string };

/** Creates the worktree on first use; an existing one is reused as is. */
export async function ensureWorktree(
  repoRoot: string,
  conversationId: number,
  base?: string,
  branch?: string,
): Promise<EnsureResult> {
  const target = worktreePaths(repoRoot, conversationId, branch);
  try {
    if (!existsSync(join(repoRoot, ".git"))) return { status: "no-git" };
    if (existsSync(join(target.dir, ".git"))) return { status: "ok", ...target };

    await mkdir(join(repoRoot, ".worktrees"), { recursive: true });
    const from = base ?? ((await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || "HEAD");

    // Branch may already exist from an earlier session: attach instead of creating.
    const known = await git(repoRoot, ["branch", "--list", target.branch]).catch((error: unknown) => {
      logError("worktree", `could not check branch ${target.branch}`, error);
      return "";
    });
    const args = known.trim().length > 0
      ? ["worktree", "add", target.dir, target.branch]
      : ["worktree", "add", "-b", target.branch, target.dir, from];
    await git(repoRoot, args);
    log("worktree", "created", { conversationId, dir: target.dir, branch: target.branch, from });
    return { status: "ok", ...target };
  } catch (error) {
    const said = (error as Error).message;
    // A branch another checkout already holds is the common refusal, and the one that
    // would otherwise look like a working chat on a shared tree.
    const taken = /already (used by|checked out)/i.test(said);
    logError("worktree", `could not create worktree for conversation ${conversationId}`, error);
    return {
      status: "error",
      message: taken ? `branch ${target.branch} is already checked out elsewhere` : said.slice(0, 300),
    };
  }
}

type RemoveResult =
  | { status: "removed"; branch: string }
  | { status: "unmerged"; branch: string; commits: number }
  | { status: "absent"; branch: string }
  | { status: "error"; message: string };

/**
 * Drops a conversation's checkout. Refuses while the branch still has commits that
 * are not on the main branch: that work only exists in this worktree.
 *
 * `dir` is for a checkout that is not where the conversation id says it is — an
 * adopted stray keeps the directory it was found under.
 */
export async function removeWorktree(
  repoRoot: string,
  conversationId: number,
  options: { force?: boolean; base?: string; dir?: string } = {},
): Promise<RemoveResult> {
  const derived = worktreePaths(repoRoot, conversationId);
  const dir = options.dir ?? derived.dir;
  try {
    if (!existsSync(dir)) return { status: "absent", branch: derived.branch };
    const branch = await branchIn(dir, derived.branch);
    const base = options.base ?? (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const ahead = Number((await git(repoRoot, ["rev-list", "--count", `${base}..${branch}`])).trim()) || 0;
    if (ahead > 0 && options.force !== true) {
      log("worktree", "refusing to remove unmerged worktree", { conversationId, branch, ahead });
      return { status: "unmerged", branch, commits: ahead };
    }
    await git(repoRoot, ["worktree", "remove", "--force", dir]);
    await git(repoRoot, ["worktree", "prune"]);
    await git(repoRoot, ["branch", "-D", branch]).catch((error: unknown) => {
      logError("worktree", `could not delete branch ${branch} after removal`, error);
      return "";
    });
    log("worktree", "removed", { conversationId, branch, discardedCommits: ahead });
    return { status: "removed", branch };
  } catch (error) {
    logError("worktree", `could not remove worktree ${conversationId}`, error);
    return { status: "error", message: (error as Error).message };
  }
}

export type ReclaimResult = {
  removed: { conversationId: number; branch: string }[];
  kept: { conversationId: number; branch: string; reason: "unmerged" | "dirty" | "unknown"; detail?: string }[];
  /** Why nothing was looked at, when the repo itself was the problem. */
  skipped?: "no-base";
};

/**
 * Whether a checkout has anything in it that git does not already have elsewhere.
 *
 * Submodules have to be asked separately: the parent's `status` says nothing about files a
 * submodule's own working tree has lying around, and a removal takes those with it.
 */
async function unsaved(target: string): Promise<string | undefined> {
  const top = await git(target, ["status", "--porcelain", "--ignore-submodules=none"]).catch((error: unknown) => {
    logError("worktree", "could not read worktree status", error);
    return undefined;
  });
  if (top === undefined || top.trim().length > 0) return top;
  const sub = await git(target, ["submodule", "foreach", "--recursive", "--quiet", "git status --porcelain"]).catch((error: unknown) => {
    logError("worktree", "could not read submodule status", error);
    return "";
  });
  return sub.trim().length > 0 ? sub : "";
}

/**
 * The last time anything happened in a checkout: a commit, a write to the index, or a
 * change at the top level. The directory's own mtime only moves when a top-level entry
 * changes, so work inside `src/` would look idle for weeks.
 */
async function lastTouchMs(dir: string): Promise<number | undefined> {
  try {
    const committed = Number((await git(dir, ["log", "-1", "--format=%ct"])).trim()) * 1000;
    const gitDir = (await git(dir, ["rev-parse", "--absolute-git-dir"])).trim();
    let indexMs = 0;
    if (gitDir.length > 0) {
      try {
        indexMs = (await stat(join(gitDir, "index"))).mtimeMs;
      } catch {
        indexMs = 0;
      }
    }
    const dirMs = (await stat(dir)).mtimeMs;
    return Math.max(Number.isFinite(committed) ? committed : 0, indexMs, dirMs);
  } catch {
    return undefined;
  }
}

async function isWorktreeIdle(dir: string, idleDays: number, nowMs: number): Promise<boolean> {
  const last = await lastTouchMs(dir);
  // A checkout whose activity cannot be read is not idle: a sweep must not guess.
  if (last === undefined) return false;
  return nowMs - last > idleDays * 86_400_000;
}

/**
 * Drops the checkouts of conversations that no longer exist. Nothing deletes them on
 * purpose — the storage can be reset, migrated, or lose rows while `.worktrees` stays
 * on disk — so a boot is the only place that can notice.
 *
 * It only ever removes work that is already in the base branch and clean: an orphan
 * with unmerged commits or uncommitted files is someone's work, and a sweep is not
 * allowed to be the thing that loses it. Those are kept and logged instead.
 *
 * A directory whose name carries no conversation id is an adopted stray. `ownerOf`
 * says which chat claimed it; a directory nobody claims is left alone, because the
 * person who created it may still want to adopt it.
 */
export async function reclaimWorktrees(
  repoRoot: string,
  live: Set<number>,
  options: {
    base?: string;
    idleDays?: number;
    nowMs?: number;
    busy?: Set<number>;
    ownerOf?: (dir: string) => Promise<number | undefined>;
  } = {},
): Promise<ReclaimResult> {
  const root = join(repoRoot, ".worktrees");
  if (!existsSync(root)) return { removed: [], kept: [] };
  const base =
    options.base ??
    (
      await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch((error: unknown) => {
        logError("worktree", "could not read base branch for reclaim", error);
        return "";
      })
    ).trim();
  // Detached HEAD has no name to compare against, and `HEAD..branch` is not a range.
  if (base === "" || base === "HEAD") return { removed: [], kept: [], skipped: "no-base" };

  const idleDays = options.idleDays ?? 0;
  const nowMs = options.nowMs ?? Date.now();
  const removed: ReclaimResult["removed"] = [];
  const kept: ReclaimResult["kept"] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    logError("worktree", "could not read .worktrees for reclaim", error);
    return [];
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (!existsSync(join(dir, ".git"))) continue;
    const match = /^conv-(\d+)$/.exec(entry.name);
    const conversationId = match !== null ? Number(match[1]) : await options.ownerOf?.(dir);
    if (conversationId === undefined) continue;
    if (live.has(conversationId)) {
      if (options.busy?.has(conversationId) || idleDays <= 0) continue;
      if (!(await isWorktreeIdle(dir, idleDays, nowMs))) continue;
    }
    const branch = await branchIn(dir, worktreePaths(repoRoot, conversationId).branch);
    const ahead = await git(repoRoot, ["rev-list", "--count", `${base}..${branch}`])
      .then((out) => Number(out.trim()))
      .catch((error: unknown) => {
        logError("worktree", `could not count commits on ${branch}`, error);
        return undefined;
      });
    if (ahead === undefined || !Number.isFinite(ahead)) {
      kept.push({ conversationId, branch, reason: "unknown", detail: `no branch ${branch}` });
      continue;
    }
    if (ahead > 0) {
      kept.push({ conversationId, branch, reason: "unmerged", detail: `${ahead} commit(s)` });
      continue;
    }
    const dirty = await unsaved(dir);
    if (dirty === undefined || dirty.trim().length > 0) {
      kept.push({
        conversationId,
        branch,
        reason: "dirty",
        detail: dirty === undefined ? "could not read status" : `${dirty.trim().split("\n").length} file(s)`,
      });
      continue;
    }
    try {
      // --force is not the safety decision here — the two checks above are. It is only for git's
      // own refusals that have nothing to do with whether the work is safe to drop: a checkout
      // with submodules is refused outright, and those have been checked separately above.
      await git(repoRoot, ["worktree", "remove", "--force", dir]);
      await git(repoRoot, ["branch", "-D", branch]).catch((error: unknown) => {
        logError("worktree", `could not delete reclaimed branch ${branch}`, error);
        return "";
      });
      removed.push({ conversationId, branch });
    } catch (error) {
      kept.push({ conversationId, branch, reason: "unknown", detail: (error as Error).message });
    }
  }
  await git(repoRoot, ["worktree", "prune"]).catch((error: unknown) => {
    logError("worktree", "could not prune worktrees", error);
    return "";
  });
  if (removed.length > 0 || kept.length > 0) {
    log("worktree", "reclaimed orphaned checkouts", {
      repoRoot,
      removed: removed.map((item) => item.conversationId),
      kept: kept.map((item) => `${item.conversationId}:${item.reason}`),
    });
  }
  return { removed, kept };
}

type MergeResult =
  | { status: "merged"; branch: string; base: string; commits: number }
  | { status: "up-to-date"; branch: string; base: string }
  | { status: "dirty"; branch: string; files: string[] }
  | { status: "main-dirty"; base: string; files: string[] }
  | { status: "conflict"; branch: string; base: string; conflicts: string[] }
  | { status: "error"; message: string };

/**
 * Merges a conversation's branch back into the main worktree's branch.
 * Refuses instead of guessing: both sides must be committed, and a conflict aborts
 * the merge and comes back as data so the agent can be asked to resolve it.
 *
 * `dir` is for a checkout that is not where the conversation id says it is — an
 * adopted stray keeps the directory it was found under.
 */
export async function mergeWorktree(
  repoRoot: string,
  conversationId: number,
  baseOverride?: string,
  dirOverride?: string,
): Promise<MergeResult> {
  const derived = worktreePaths(repoRoot, conversationId);
  const dir = dirOverride ?? derived.dir;
  try {
    if (!existsSync(dir)) return { status: "error", message: "no checkout" };
    const branch = await branchIn(dir, derived.branch);
    const base = baseOverride ?? (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch === base) return { status: "up-to-date", branch, base };

    const worktreeDirty = (await git(dir, ["status", "--porcelain"])).trim();
    if (worktreeDirty.length > 0) {
      return { status: "dirty", branch, files: worktreeDirty.split("\n").map((line) => line.slice(3)) };
    }

    const ahead = Number((await git(repoRoot, ["rev-list", "--count", `${base}..${branch}`])).trim());
    if (!Number.isFinite(ahead) || ahead === 0) return { status: "up-to-date", branch, base };

    const mainDirty = (await git(repoRoot, ["status", "--porcelain"])).trim();
    if (mainDirty.length > 0) {
      return {
        status: "main-dirty",
        base,
        files: mainDirty.split("\n").map((line) => line.slice(3)),
      };
    }

    try {
      await git(repoRoot, ["merge", "--no-ff", "-m", `merge ${branch} into ${base}`, branch]);
      log("worktree", "merged", { conversationId, branch, base, commits: ahead });
      return { status: "merged", branch, base, commits: ahead };
    } catch (error) {
      const unmerged = await git(repoRoot, ["diff", "--name-only", "--diff-filter=U"]).catch((error: unknown) => {
        logError("worktree", "could not list conflicted files", error);
        return "";
      });
      await git(repoRoot, ["merge", "--abort"]).catch(() => { /* abort is best-effort after a failed merge */ });
      const conflicts = unmerged
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (conflicts.length > 0) {
        log("worktree", "merge conflicted", { conversationId, branch, base, conflicts });
        return { status: "conflict", branch, base, conflicts };
      }
      return { status: "error", message: (error as Error).message };
    }
  } catch (error) {
    logError("worktree", `merge failed for conversation ${conversationId}`, error);
    return { status: "error", message: (error as Error).message };
  }
}

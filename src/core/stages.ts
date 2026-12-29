import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { classify, glab } from "../git/glab.ts";

import { log, logError } from "../log.ts";

// The pipeline a chat's work walks through, derived from what git and GitLab
// already know: commits, the base branch, the MR, its review rounds. The bridge
// names no stage of its own — it reports facts, and the client draws them.
//
// Rounds matter because review bots are capped: the team limits a merge request to
// three rounds of machine review, so "how many rounds has this had" is the one
// number that decides whether merging is still allowed.

const run = promisify(execFile);

/** A stage is a fact plus the one thing that moves it forward. */
export type Stage = {
  key: string;
  label: string;
  state: "todo" | "active" | "done" | "blocked";
  /** What to do next, when something is. */
  nextAction?: string;
  /** What stops the next action, when something does. */
  blockedBy?: string;
  /** A short fact to show on the row: a sha, an MR id, a count. */
  detail?: string;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

/** Whether every commit of `branch` is already in `into`. */
async function mergedInto(cwd: string, branch: string, into: string): Promise<boolean> {
  try {
    await run("git", ["merge-base", "--is-ancestor", branch, into], { cwd });
    return true;
  } catch (error: unknown) {
    // Non-ancestor is the expected negative case for merge-base --is-ancestor.
    void error;
    return false;
  }
}

/** How far `branch` is ahead of and behind `base`, from the base's point of view. */
async function distance(cwd: string, base: string, branch: string): Promise<{ ahead: number; behind: number }> {
  try {
    const out = await git(cwd, ["rev-list", "--left-right", "--count", `${base}...${branch}`]);
    const [behind, ahead] = out.trim().split(/\s+/).map((n) => Number(n));
    return { ahead: ahead ?? 0, behind: behind ?? 0 };
  } catch (error: unknown) {
    logError("stages", "could not compute branch distance", error);
    return { ahead: 0, behind: 0 };
  }
}

type RawNote = { system?: boolean; created_at?: string; author?: { username?: string }; body?: string };
type RawDiscussion = { notes?: RawNote[]; position?: { head_sha?: string } };

/**
 * Every note the review bot writes is stamped with the run that produced it:
 * `<!-- ocr-12129-19664-57cbccb2eb6e7db8 -->` on a line comment,
 * `<!-- ocr-summary-run:12178-19742 -->` on the summary. Two notes from one run are
 * one round however many of them there are.
 */
const OCR_RUN = /<!--\s*ocr-(?:summary-run:)?(\d+)-(\d+)/;

/**
 * Review rounds: one per run of the review bot, plus one per commit a person has
 * commented on. The bot posts as an ordinary user with no diff position, so counting
 * comments or commits alone reported a single round for every merge request however
 * many times it had been reviewed — and a cap of three that no request could reach.
 * Exported so the rule can be checked against real merge requests, not only a stub.
 */
export function countRounds(rows: RawDiscussion[]): { rounds: number; reviewers: string[] } {
  const runs = new Set<string>();
  const heads = new Set<string>();
  const people = new Set<string>();
  // A plain "LGTM" with no diff position and no bot stamp still counts once.
  let bare = false;
  for (const row of rows) {
    for (const note of row.notes ?? []) {
      if (note.system === true) continue;
      const who = note.author?.username;
      if (who !== undefined && who.length > 0) people.add(who);
      const stamp = OCR_RUN.exec(note.body ?? "");
      if (stamp !== null) {
        runs.add(`${stamp[1]}-${stamp[2]}`);
      } else if (row.position?.head_sha !== undefined && row.position.head_sha.length > 0) {
        heads.add(row.position.head_sha);
      } else {
        bare = true;
      }
    }
  }
  return { rounds: runs.size + heads.size + (bare ? 1 : 0), reviewers: [...people] };
}

async function reviewRounds(projectPath: string, iid: number): Promise<{ rounds: number; reviewers: string[] }> {
  const result = await glab(projectPath, ["api", `projects/:id/merge_requests/${iid}/discussions?per_page=100`]);
  if (classify(result) !== undefined) return { rounds: 0, reviewers: [] };
  let rows: RawDiscussion[];
  try {
    rows = JSON.parse(result.stdout) as RawDiscussion[];
  } catch (error: unknown) {
    logError("stages", "invalid discussions JSON from glab", error);
    return { rounds: 0, reviewers: [] };
  }
  return countRounds(rows);
}

/** The open merge request from `branch` into `target`, if there is one. */
async function openRequest(projectPath: string, branch: string, target: string): Promise<number | undefined> {
  const query = `projects/:id/merge_requests?state=opened&per_page=20&source_branch=${encodeURIComponent(branch)}`;
  const result = await glab(projectPath, ["api", query]);
  if (classify(result) !== undefined) return undefined;
  let rows: Array<{ iid?: number; target_branch?: string; source_branch?: string }>;
  try {
    rows = JSON.parse(result.stdout) as Array<{ iid?: number; target_branch?: string; source_branch?: string }>;
  } catch (error: unknown) {
    logError("stages", "invalid merge_requests JSON from glab", error);
    return undefined;
  }
  // One source branch can feed several targets: this team asks base for test and
  // feature/server for release, and the strip must not confuse the two.
  const hit = rows.find((row) => row.target_branch === target && row.source_branch === branch);
  return hit?.iid;
}

export type StageReport = {
  branch: string;
  /** The branch work is cut from, where the dev stage is measured. */
  origin: string;
  /** Where 提测 goes: a branch, not the project's default. */
  base: string;
  target: string;
  rounds: number;
  roundLimit: number;
  reviewers: string[];
  stages: Stage[];
};

/** Whether a maintainer has merged `branch` into `target`. */
async function mergedIntoRequest(projectPath: string, branch: string, target: string): Promise<boolean> {
  const result = await glab(projectPath, [
    "api",
    `projects/:id/merge_requests?state=merged&source_branch=${encodeURIComponent(branch)}&per_page=100`,
  ]);
  if (classify(result) !== undefined) return false;
  try {
    const rows = JSON.parse(result.stdout) as Array<{ target_branch?: string }>;
    return rows.some((row) => row.target_branch === target);
  } catch (error: unknown) {
    logError("stages", "invalid merged MRs JSON from glab", error);
    return false;
  }
}

/**
 * Derives the four stages of this team's pipeline: develop, hand to test, ask for
 * release, ship. Every fact comes from git or GitLab; nothing is remembered, so a
 * strip can never claim a state the repository does not have.
 */
export async function deriveStages(
  projectPath: string,
  worktree: string,
  options: { origin?: string; base: string; branch: string; target: string; roundLimit: number },
): Promise<StageReport> {
  const base = options.base.trim().length > 0 ? options.base.trim() : "release/test";
  // 开发 is measured from where the branch was cut, not from where it is going:
  // a chat on release/test's child has no commits over master, and would look
  // stalled if the two were confused.
  const origin = (options.origin ?? "").trim().length > 0 ? (options.origin ?? "").trim() : base;
  const branch = options.branch.trim();
  const target = options.target.trim().length > 0 ? options.target.trim() : "feature/server";
  const limit = options.roundLimit > 0 ? options.roundLimit : 3;
  const stages: Stage[] = [];

  const { ahead } = await distance(projectPath, origin, branch);
  const { behind } = await distance(projectPath, base, branch);
  // In the test branch means merged, not "has nothing to merge": a branch that
  // has not started yet is not a branch that already passed 提测.
  const inBase = await mergedInto(projectPath, branch, base);
  const devDone = ahead > 0 || inBase;

  stages.push({
    key: "dev",
    label: "开发",
    state: devDone ? "done" : "active",
    detail: ahead > 0 ? `${ahead} 个提交` : branch,
    nextAction: devDone ? undefined : "在这个分支上改代码并提交",
  });

  const baseRequest = await openRequest(projectPath, branch, base).catch((error: unknown) => {
    logError("stages", "could not look up base MR", error);
    return undefined;
  });
  stages.push({
    key: "test",
    label: `提测到 ${base}`,
    state: inBase ? "done" : devDone ? "active" : "todo",
    detail: inBase ? undefined : baseRequest !== undefined ? `!${baseRequest}` : devDone ? `${behind} 个提交落后` : undefined,
    nextAction: inBase
      ? undefined
      : !devDone
        ? "开发完成后合到 " + base
        : baseRequest !== undefined
          ? "等 MR 合入"
          : `合到 ${base} 并推送`,
  });

  // Release is where the cap lives: a merge request that has used its rounds cannot
  // merge again, and the strip says so before the button is pressed.
  //
  // The merge into the release target is a maintainer's, not this chat's: what a
  // person does at this step is ask — an MR from the branch they own, plus an
  // 上线申请 — so the step is named for the ask, not for the merge it hopes for.
  const releaseMr = await openRequest(projectPath, branch, target).catch((error: unknown) => {
    logError("stages", "could not look up release MR", error);
    return undefined;
  });
  let rounds = 0;
  let reviewers: string[] = [];
  if (releaseMr !== undefined) {
    const counted = await reviewRounds(projectPath, releaseMr).catch((error: unknown) => {
      logError("stages", "could not count MR review rounds", error);
      return { rounds: 0, reviewers: [] as string[] };
    });
    rounds = counted.rounds;
    reviewers = counted.reviewers;
  }
  const shipped = branch !== "" && (await mergedIntoRequest(projectPath, branch, target));
  const blocked = releaseMr !== undefined && rounds >= limit;
  stages.push({
    key: "release",
    label: "发上线申请",
    state: shipped ? "done" : blocked ? "blocked" : releaseMr !== undefined ? "active" : "todo",
    detail: releaseMr !== undefined ? `!${releaseMr} · 第 ${Math.min(rounds + 1, limit)}/${limit} 轮` : undefined,
    blockedBy: blocked ? `机器评审已评 ${rounds} 轮（上限 ${limit}）` : undefined,
    nextAction: shipped
      ? undefined
      : releaseMr !== undefined
        ? blocked
          ? "人工 review 或改需求"
          : "看评审意见并推修复"
        : inBase
          ? `从 ${branch} 提 MR 到 ${target}，并发上线申请`
          : `等提测通过后从 ${branch} 提 MR 到 ${target}，并发上线申请`,
  });
  stages.push({
    key: "ship",
    label: "上线",
    state: shipped ? "active" : "todo",
    nextAction: shipped ? "提发布单" : undefined,
  });

  log("stages", "derived", { branch, origin, base, target, rounds, limit });
  return { branch, origin, base, target, rounds, roundLimit: limit, reviewers, stages };
}

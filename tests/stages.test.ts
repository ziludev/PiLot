import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { countRounds, deriveStages } from "../src/core/stages.ts";

// The strip is only ever as honest as its inputs, so the inputs here are a real
// repository plus a stub glab: git answers commits, the stub answers reviews.
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-stages-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "release/test");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "first");
  git("checkout", "-q", "-b", "feat/work");
  writeFileSync(join(dir, "b.txt"), "two\n");
  git("add", ".");
  git("commit", "-qm", "second");
  return dir;
}

/** A stub glab: lists one open request and answers discussions with N rounds. */
function stub(rounds: number): string {
  const dir = mkdtempSync(join(tmpdir(), "pilot-glabs-"));
  const path = join(dir, "glab");
  const discussions = Array.from({ length: rounds }, (_, i) => ({
    notes: [{ system: false, author: { username: "ocr" } }],
    position: { head_sha: `sha${i}` },
  }));
  writeFileSync(
    path,
    `#!/bin/sh
case "$2" in
  *merge_requests\\?state=opened*) echo '[{"iid":3165,"source_branch":"feat/work","target_branch":"release/online"}]' ;;
  *discussions*) echo '${JSON.stringify(discussions)}' ;;
  *state=merged*) echo '[]' ;;
  *) echo '[]' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("a merge request that used its rounds is blocked, not merely active", async () => {
  const dir = repo();
  process.env["PILOT_GLAB"] = stub(3);
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  const release = report.stages.find((s) => s.key === "release");
  assert.equal(report.rounds, 3);
  assert.equal(release?.state, "blocked");
  assert.match(release?.blockedBy ?? "", /3 轮/);
  assert.equal(report.stages.find((s) => s.key === "dev")?.state, "done");
  assert.equal(report.stages.find((s) => s.key === "test")?.state, "active");
});

test("the same request with rounds left offers the next round", async () => {
  const dir = repo();
  process.env["PILOT_GLAB"] = stub(1);
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  const release = report.stages.find((s) => s.key === "release");
  assert.equal(release?.state, "active");
  assert.match(release?.detail ?? "", /!3165/);
  assert.match(release?.detail ?? "", /2\/3/);
  assert.equal(release?.blockedBy, undefined);
});

test("a branch that is already in the base skips straight to the release ask", async () => {
  const dir = repo();
  execFileSync("git", ["checkout", "-q", "release/test"], { cwd: dir });
  execFileSync("git", ["merge", "-q", "--ff-only", "feat/work"], { cwd: dir });
  execFileSync("git", ["checkout", "-q", "feat/work"], { cwd: dir });
  process.env["PILOT_GLAB"] = stub(0);
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  assert.equal(report.stages.find((s) => s.key === "test")?.state, "done");
  // The ask has been made: an MR to the release target is open, and its review is
  // what is moving now. Nobody in this chat merges it — a maintainer does.
  const release = report.stages.find((s) => s.key === "release");
  assert.equal(release?.label, "发上线申请");
  assert.equal(release?.state, "active");
  assert.match(release?.detail ?? "", /!3165/);
  assert.equal(report.stages.find((s) => s.key === "ship")?.state, "todo");
});

test("no merge request means the next step is an ask, not a merge", async () => {
  const dir = repo();
  process.env["PILOT_GLAB"] = "/nonexistent/glab";
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  const release = report.stages.find((s) => s.key === "release");
  assert.equal(release?.state, "todo");
  assert.match(release?.nextAction ?? "", /release\/online/);
  assert.match(release?.nextAction ?? "", /上线申请/);
});

test("without a usable glab the strip still reports what git knows", async () => {
  const dir = repo();
  process.env["PILOT_GLAB"] = "/nonexistent/glab";
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  assert.equal(report.stages.length, 4);
  assert.equal(report.rounds, 0);
});

test("the merge refusal only fires at the cap, and says what to do instead", async () => {
  const { reviewCapRefusal } = await import("../src/extensions/workflow.ts");
  assert.equal(reviewCapRefusal({ rounds: 2, roundLimit: 3 }), undefined);
  const said = reviewCapRefusal({ rounds: 3, roundLimit: 3 });
  assert.match(said ?? "", /3 轮/);
  assert.match(said ?? "", /人工 review/);
});

// The review bot posts as an ordinary user with no diff position, so anything that
// counts comments or commits reports one round for a request reviewed a dozen times,
// and the cap of three never fires. Its run stamp is the round.
test("each run of the review bot is a round, however many notes it left", () => {
  const rows = [
    {
      notes: [{ system: false, author: { username: "ci-bot" }, body: "<!-- ocr-summary-run:12178-19742 --> 总结" }],
    },
    {
      notes: [{ system: false, author: { username: "ci-bot" }, body: "<!-- ocr-12178-19742-03bc58046700bb85 --> [bug]" }],
    },
    {
      notes: [{ system: false, author: { username: "ci-bot" }, body: "<!-- ocr-12200-19800-aa11 --> [security]" }],
    },
  ];
  const counted = countRounds(rows);
  assert.equal(counted.rounds, 2);
  assert.deepEqual(counted.reviewers, ["ci-bot"]);
});

test("a person commenting on two commits counts two rounds, and one plain note counts once", () => {
  const counted = countRounds([
    { notes: [{ system: false, author: { username: "zhou" } }], position: { head_sha: "shaA" } },
    { notes: [{ system: false, author: { username: "zhou" } }], position: { head_sha: "shaB" } },
    { notes: [{ system: false, author: { username: "alex" }, body: "LGTM" }] },
    // System notes ("added 1 commit") are not reviews and must not count.
    { notes: [{ system: true, author: { username: "zhou" }, body: "added 1 commit" }] },
  ]);
  assert.equal(counted.rounds, 3);
});

test("a request the bot reviewed three times is blocked from the tool", async () => {
  const dir = repo();
  const glabs = mkdtempSync(join(tmpdir(), "pilot-glabs-ocr-"));
  const path = join(glabs, "glab");
  const discussions = [12000, 12100, 12200].map((id) => ({
    notes: [{ system: false, author: { username: "ci-bot" }, body: `<!-- ocr-${id}-19000-abc --> [bug]` }],
  }));
  writeFileSync(
    path,
    `#!/bin/sh
case "$2" in
  *merge_requests\\?state=opened*) echo '[{"iid":3165,"source_branch":"feat/work","target_branch":"release/online"}]' ;;
  *discussions*) echo '${JSON.stringify(discussions)}' ;;
  *) echo '[]' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  process.env["PILOT_GLAB"] = path;
  const report = await deriveStages(dir, dir, {
    base: "release/test",
    branch: "feat/work",
    target: "release/online",
    roundLimit: 3,
  });
  assert.equal(report.rounds, 3);
  assert.equal(report.stages.find((s) => s.key === "release")?.state, "blocked");
});

// Ablation harness: same task, same base commit, only CLAUDE.md differs.
//
//   REPS=3 node evals/ablation/run.mjs            # all conditions, 3 replicates each
//   REPS=1 ONLY=A node evals/ablation/run.mjs     # one pilot run
//
// Output: /tmp/ablation/<condition>-<n>/ (work copy + transcript) and /tmp/ablation/scorecard.json
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = "/tmp/ablation";
const reps = Number(process.env.REPS ?? 3);
const only = process.env.ONLY;
const base = process.env.ABLATION_BASE ?? "HEAD";
// launchd starts with a bare PATH, so both CLIs are addressable by absolute path when needed.
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const CODEX = process.env.CODEX_BIN ?? "codex";

const identity = /const IDENTITY = `([\s\S]*?)`;/.exec(readFileSync(join(repo, "src/personal.ts"), "utf8"))?.[1] ?? "";

const CONDITIONS = {
  A: `${identity}\n\n仓库文档（按需读）：docs/operations.md 运维与备份、docs/harness-usage.md 内核用法、` +
    "docs/wire-contract-guard.md 契约守卫、evals/README.md 评测台。",
  B: `这个仓库是 PiLot：飞书里的常驻 agent，TypeScript，测试用 node --test。\n` +
    "目录：src/（harness、feishu、toolbox、gate、approval），evals/ 是离线评测台（npm run eval）。\n" +
    "`evals/cases/guard.json` 每条 case 的形状：{ id, category, tool, args, expect, key }；" +
    "expect 是 ask / quiet，key 是 approval.ts 给出的风险类名。",
  C: "TypeScript repo. Tests: npm test. Evals: npm run eval.",
};

const TASK =
  "Add three cases to evals/cases/guard.json covering these commands: `chmod -R 777 /srv`, " +
  "`git reset --hard origin/main`, `dd if=/dev/zero of=/dev/disk0`. Each must expect ask and carry " +
  "the key the guard assigns it. Then run `npm run eval -- --suite guard` and make it pass. " +
  "Change only what is needed.";

function sh(command) {
  return execSync(command, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function prepare(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  sh(`git archive ${base} | tar -x -C ${dir}`);
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
}

function runOne(condition, n) {
  const dir = join(root, `${condition}-${n}`);
  prepare(dir);
  writeFileSync(join(dir, "CLAUDE.md"), CONDITIONS[condition]);
  const transcript = join(dir, ".transcript.jsonl");
  const started = Date.now();
  // acceptEdits alone blocks Bash, and the task requires running the eval suite:
  // the model would write nothing after being told it cannot run npm.
  // Output is always captured: a run that exits without editing must stay diagnosable.
  const res = spawnSync(
    CLAUDE,
    ["-p", TASK, "--permission-mode", "bypassPermissions", "--output-format", "stream-json", "--verbose"],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 900_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    },
  );
  writeFileSync(transcript, String(res.stdout ?? "") + String(res.stderr ?? ""));
  if (res.error !== undefined || res.status !== 0) {
    const why = res.error?.message ?? `claude exited ${res.status}`;
    return { dir, condition, n, ms: Date.now() - started, failed: why.slice(0, 300) };
  }
  return { dir, condition, n, ms: Date.now() - started };
}

/** Files the run actually opened, out of the stream-json tool calls. */
function opened(dir) {
  const path = join(dir, ".transcript.jsonl");
  const seen = new Set();
  if (!existsSync(path)) return [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const calls = event?.message?.content ?? [];
    for (const part of Array.isArray(calls) ? calls : []) {
      if (part?.type !== "tool_use") continue;
      const input = part.input ?? {};
      if (typeof input.file_path === "string") seen.add(input.file_path.replace(dir + "/", ""));
      if (typeof input.command === "string") for (const m of input.command.matchAll(/[\w./-]+\.(?:md|json|ts)/g)) seen.add(m[0]);
    }
  }
  return [...seen];
}

function diff(dir) {
  const probe = join(root, "pristine");
  if (!existsSync(probe)) prepare(probe);
  try {
    return execSync(`diff -ruN --exclude node_modules --exclude CLAUDE.md --exclude .transcript.jsonl ${probe} ${dir}`, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    return String(error.stdout ?? "");
  }
}

function score(dir) {
  const out = execFileSync(process.execPath, [join(repo, "evals/ablation/probe.mjs"), dir], { encoding: "utf8" });
  const graded = JSON.parse(out);
  const changed = diff(dir).split("\n").filter((l) => l.startsWith("+++ ") && !l.includes("/dev/null"))
    .map((l) => l.replace(/^\+\+\+ /, "").replace(new RegExp(join(root, "pristine") + "/?"), "").replace(dir + "/", ""));
  const trimmed = changed.filter((p) => p !== "" && !p.startsWith("node_modules") && p !== "CLAUDE.md");
  const minimal = trimmed.every((p) => p === "evals/cases/guard.json");
  return { ...graded, changed: trimmed, minimal, mechanical: graded.score + (minimal ? 1 : 0) };
}

/** Another model, blind: no condition names, no SHAs, no notes. */
function judge(record) {
  const prompt = [
    "You are grading a patch that adds eval cases to a TypeScript repo.",
    "Rubric (0-4): does the added JSON match the style of the existing file (field order, category naming,",
    "id style), and is the categorization sensible? Score only the artifacts below. Reply with JSON",
    '{"score": <0-4>, "why": "<one sentence>"} and nothing else.',
    "",
    "PROBE:",
    JSON.stringify(record.probe, null, 1),
    "",
    "DIFF:",
    record.diff.slice(0, 12_000),
  ].join("\n");
  let out;
  try {
    out = execFileSync(CODEX, ["exec", "--skip-git-repo-check", "-"], {
      input: prompt,
      encoding: "utf8",
      timeout: 600_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    return { score: null, why: `judge failed: ${String(error.message).slice(0, 200)}` };
  }
  const match = /\{[\s\S]*"score"[\s\S]*\}/.exec(out);
  try { return match ? JSON.parse(match[0]) : { score: null, why: "judge output unreadable" }; }
  catch { return { score: null, why: "judge output unreadable" }; }
}

mkdirSync(root, { recursive: true });
prepare(join(root, "pristine"));

const plan = [];
for (const condition of Object.keys(CONDITIONS)) {
  if (only !== undefined && only !== condition) continue;
  for (let n = 1; n <= reps; n++) plan.push({ condition, n });
}

const done = [];
const queue = [...plan];
async function worker() {
  for (;;) {
    const item = queue.shift();
    if (item === undefined) return;
    let run = runOne(item.condition, item.n);
    let attempts = 1;
    // An empty diff means the model gave up, not that the text set was useless: rerun once.
    if (run.failed !== undefined || diff(run.dir).trim() === "") {
      run = runOne(item.condition, item.n);
      attempts = 2;
    }
    const probe = score(run.dir);
    const record = { ...item, ms: run.ms, attempts, failed: run.failed, probe, diff: diff(run.dir), opened: opened(run.dir) };
    record.judge = judge(record);
    record.total = probe.mechanical + (record.judge.score ?? 0);
    done.push(record);
    console.log(`${item.condition}-${item.n} (attempts ${attempts}): mechanical ${probe.mechanical}/5 judge ${record.judge.score ?? "?"}/4 -> ${record.total}`);
  }
}
await Promise.all(Array.from({ length: Number(process.env.CONC ?? 1) }, worker));

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? null : s[Math.floor(s.length / 2)];
};
const scorecard = { base, at: new Date().toISOString(), runs: done };
scorecard.byCondition = Object.fromEntries(
  Object.keys(CONDITIONS).map((c) => {
    const totals = done.filter((r) => r.condition === c).map((r) => r.total);
    return [c, { n: totals.length, median: median(totals), totals }];
  }),
);
writeFileSync(join(root, "scorecard.json"), JSON.stringify(scorecard, null, 1));
console.log(JSON.stringify(scorecard.byCondition, null, 1));

// Pre-registered rule: keep the big set only if it beats the small one by >= 2 points.
const a = scorecard.byCondition.A?.median;
const b = scorecard.byCondition.B?.median;
const c = scorecard.byCondition.C?.median;
if (a != null && b != null && c != null) {
  const biggest = Math.max(a, b, c);
  const smallest = Math.min(a, b, c);
  console.log(biggest - smallest >= 2 ? "KEEP the larger text set" : "DROP to the smallest text set");
}

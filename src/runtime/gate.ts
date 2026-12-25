import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describeFindings, inspectDiff, type CheatFinding } from "../core/anticheat.ts";
import { changedContracts, contractHashes, type ContractHashes } from "../core/contract-hash.ts";
import { log, logError } from "../log.ts";

/**
 * A stage's verdict comes from a script, not from the paragraph the stage wrote about itself.
 *
 * The pipeline used to trust "我做完了": a child could finish with the tests red, or with nothing on
 * disk at all, and the report still read like success. Every check here is either something git can
 * see or something the filesystem can measure, so a stage that did not do the work fails even when
 * its prose is confident. Checks that a script cannot honestly judge stay soft: they show up in the
 * report as ⚠️ instead of failing work that may be fine.
 */

const run = promisify(execFile);

export type GateStage = "feature-design" | "feature-implement" | "feature-test" | "feature-review";

/** What one file looked like when the stage began. */
type FileState = { path: string; mtimeMs: number; size: number };

export type StageSnapshot = {
  /**
   * How the tree was read. `files` is a cwd git cannot see (an ignored subdirectory such as
   * `workspace/`): there the snapshot is the tree itself, because `git status` reports nothing at
   * all for a file written there — which used to read as "the stage wrote nothing".
   */
  mode: "git" | "files" | "none";
  /** False when nothing can be observed at all: hard checks degrade to warnings instead of lying. */
  repo: boolean;
  head: string;
  dirty: FileState[];
  at: number;
};

export type GateCheck = {
  name: string;
  ok: boolean;
  /** A hard check fails the stage; a soft one is advice in the report. */
  hard: boolean;
  detail?: string;
};

export type GateResult = {
  stage: GateStage;
  ok: boolean;
  checks: GateCheck[];
  lines: string[];
  /** Paths the stage changed, as git saw them: the scope a review has to look at. */
  touched?: string[];
  /** Wall time the stage took, so a report can say what the run cost. */
  ms?: number;
};

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 15_000 });
    return stdout;
  } catch {
    return undefined;
  }
}

/** The exit code, for the questions git answers by exiting (`check-ignore`): -1 when it could not run. */
async function gitExit(cwd: string, args: string[]): Promise<number> {
  try {
    await run("git", ["-C", cwd, ...args], { timeout: 15_000 });
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "number" ? code : -1;
  }
}

/** Directories no stage delivers into: walking them would make the snapshot cost the tree instead of a listing. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".next",
  ".turbo",
  ".cache",
  ".data",
  ".playwright-mcp",
]);

/** Upper bound on a filesystem snapshot: it only has to notice a stage's own output. */
const MAX_FILES = 5000;

/** True when git looks at this cwd and reports nothing, because an enclosing .gitignore hides it. */
async function hiddenFromGit(cwd: string): Promise<boolean> {
  // `--show-prefix` is git's own view of where the cwd sits, so a symlinked path (`/tmp` on macOS
  // is `/private/tmp`) cannot make the comparison below read as "outside the repo".
  const prefix = await git(cwd, ["rev-parse", "--show-prefix"]);
  if (prefix === undefined) return false;
  const path = prefix.trim().replace(/\/$/, "");
  // At the root there is nothing above it to hide the tree.
  if (path.length === 0) return false;
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top === undefined) return false;
  // Asked from the root: inside the ignored directory the path does not resolve to itself, so
  // `check-ignore` from there answers "not ignored" for a directory that plainly is.
  // 0 = ignored, 1 = not ignored, anything else = git cannot tell, so do not guess.
  return (await gitExit(top.trim(), ["check-ignore", "-q", "--", path])) === 0;
}

/** Every file under the cwd with its mtime and size, cheap directories skipped. */
async function walkFiles(cwd: string): Promise<FileState[]> {
  const files: FileState[] = [];
  const queue: string[] = [""];
  while (queue.length > 0 && files.length < MAX_FILES) {
    const dir = queue.shift() ?? "";
    const entries = await readdir(join(cwd, dir), { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) continue;
    for (const entry of entries) {
      const path = dir.length === 0 ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(path);
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      try {
        const info = await stat(join(cwd, path));
        if (info.isFile()) files.push({ path, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Vanished between the listing and the stat: next snapshot will not have it either.
      }
    }
  }
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/**
 * The tree as it is now: HEAD plus every dirty path with its mtime. `git status` alone cannot tell
 * a file the stage edited from one that was already dirty before it started — this repository
 * normally has a few — so the mtime is what makes "did this stage touch anything" answerable.
 */
export async function collectSnapshot(cwd: string): Promise<StageSnapshot> {
  const at = Date.now();
  const head = await git(cwd, ["rev-parse", "HEAD"]);
  if (head === undefined) return { mode: "none", repo: false, head: "", dirty: [], at };
  if (await hiddenFromGit(cwd)) {
    // Subagents write into the configured workspace, and this repository ignores that directory.
    // Git answers "nothing changed" for every file a stage puts there, so the tree answers instead;
    // without this the design check fails a stage that did write its document.
    return { mode: "files", repo: true, head: "", dirty: await walkFiles(cwd), at };
  }
  // `-uall`: an untracked directory is otherwise reported as `?? docs/`, and the file the
  // stage wrote would never appear in the diff.
  const status = await git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (status === undefined) {
    // A held index (`index.lock` from a concurrent run) makes `git status` fail while HEAD still
    // reads fine. Treating that as "no dirty files" would fail a stage that did the work, with the
    // same misleading "改过：无" the ignored-cwd case used to produce.
    return { mode: "files", repo: true, head: "", dirty: await walkFiles(cwd), at };
  }
  const dirty: FileState[] = [];
  for (const line of status.split("\n")) {
    if (line.trim().length === 0) continue;
    let path = line.slice(3).trim();
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (path.includes(" -> ")) path = path.split(" -> ")[1] ?? path;
    try {
      const info = await stat(join(cwd, path));
      dirty.push({ path, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      // Deleted files still count as touched; -1 marks "no longer on disk".
      dirty.push({ path, mtimeMs: 0, size: -1 });
    }
  }
  return { mode: "git", repo: true, head: head.trim(), dirty, at };
}

/** Paths a stage changed: its commits since the snapshot, plus dirty files whose mtime/size moved. */
export async function touchedFiles(
  cwd: string,
  before: StageSnapshot,
  after: StageSnapshot,
): Promise<string[]> {
  // A transient git failure can make `after` fall back to a full filesystem scan. Diffing a git
  // snapshot against a files snapshot would mark every file in the repo as touched, so fail closed.
  if (before.mode !== after.mode) {
    log("gate", "snapshot mode changed; skipping touched-file diff", { before: before.mode, after: after.mode });
    return [];
  }
  const touched = new Set<string>();
  if (before.repo && after.repo && before.head.length > 0 && before.head !== after.head) {
    const names = (await git(cwd, ["diff", "--name-only", before.head, after.head])) ?? "";
    for (const name of names.split("\n")) {
      const path = name.trim();
      if (path.length > 0) touched.add(path);
    }
  }
  const known = new Map(before.dirty.map((file) => [file.path, file]));
  const now = new Set(after.dirty.map((file) => file.path));
  for (const file of after.dirty) {
    const old = known.get(file.path);
    if (old === undefined || old.mtimeMs !== file.mtimeMs || old.size !== file.size) touched.add(file.path);
  }
  // A file that was there and is gone was changed by the stage: deleting counts. In git mode a
  // deletion normally shows up as a dirty path with size -1, in the filesystem mode it just vanishes.
  for (const file of before.dirty) if (!now.has(file.path)) touched.add(file.path);
  return [...touched].sort();
}

/** Upper bound on a file we read to synthesize its "new file" diff — a stage does not deliver binary blobs here. */
const MAX_NEW_FILE_BYTES = 200_000;

/**
 * The stage's actual patch. `git diff` between the two HEADs when the stage committed, otherwise the
 * working tree against HEAD, always limited to the paths the stage touched so a file that was already
 * dirty before it started cannot be read as this stage's removal.
 *
 * Untracked files have no diff at all, and a brand-new test file with a skip in it would slip through;
 * so they are read and rendered as an all-added diff.
 */
async function stageDiff(
  cwd: string,
  before: StageSnapshot,
  after: StageSnapshot,
  touched: string[],
): Promise<string> {
  // The filesystem mode (an ignored subdirectory, or a held index) has no history to diff.
  if (!before.repo || !after.repo || before.head === "" || touched.length === 0) return "";
  const range = after.head !== "" && after.head !== before.head ? [before.head, after.head] : ["HEAD"];
  const tracked = (await git(cwd, ["diff", ...range, "--", ...touched])) ?? "";

  const untracked = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ...touched])) ?? "";
  const parts: string[] = tracked.length > 0 ? [tracked] : [];
  for (const path of untracked.split("\n")) {
    const name = path.trim();
    if (name.length === 0) continue;
    const info = await stat(join(cwd, name)).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size > MAX_NEW_FILE_BYTES) continue;
    const text = await readFile(join(cwd, name), "utf8").catch(() => undefined);
    if (text === undefined || text.includes("\u0000")) continue;
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    parts.push(
      `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n` +
        lines.map((line) => `+${line}`).join("\n"),
    );
  }
  return parts.join("\n");
}

const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//i;
const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(_test\.go$)|(Tests?\.java$)|(^|\/)test_[^/]+\.py$/;

export function isTestPath(path: string): boolean {
  return TEST_DIR.test(path) || TEST_FILE.test(path);
}

export function isDocPath(path: string): boolean {
  return /\.md$/i.test(path);
}

/** The design document's fixed sections: enough of them present means the structure was followed. */
const DESIGN_HEADINGS = ["目标", "非目标", "方案", "数据与接口", "取舍", "风险", "验收标准"];

async function readIfPresent(cwd: string, path: string): Promise<{ size: number; text: string } | undefined> {
  try {
    const info = await stat(join(cwd, path));
    if (!info.isFile()) return undefined;
    let text = "";
    try {
      text = await readFile(join(cwd, path), "utf8");
    } catch (error) {
      logError("gate", `could not read ${path}`, error);
    }
    return { size: info.size, text };
  } catch {
    return undefined;
  }
}

const CHECK_EVIDENCE = /(exit\s*(0|code\s*0)|BUILD SUCCESS|tests?=\s*\d+|通过|\bpassed\b|\b0 failed\b|\bOK\b|编译成功)/i;
const RUN_SUMMARY = /(通过|失败|passed|failed|tests?=\s*\d+|\d+\s*(个)?用例)/i;
const CITATION = /[\w./-]+\.[A-Za-z0-9]+:\d+/g;
const CITATION_OR_NONE = /(UNKNOWN|无法确认|无法从代码确认|无法核实)/i;
const REVIEW_VERDICT = /(必须改|建议改|通过|没问题)/;
const TESTS_CLEAN = /(通过|passed|\b0 failed\b|no failures?)/i;
const TESTS_RED = /(失败\s*[1-9]|failed\s*[1-9]|\b[1-9]\d*\s*failing)/i;

function citations(text: string): string[] {
  return [...new Set(text.match(CITATION) ?? [])];
}

async function checkDesign(
  cwd: string,
  touched: string[],
  text: string,
  repo: boolean,
): Promise<GateCheck[]> {
  const docs = touched.filter(isDocPath);
  let chosen: { path: string; size: number; text: string } | undefined;
  for (const path of docs) {
    const info = await readIfPresent(cwd, path);
    if (info !== undefined && info.size >= 300) {
      chosen = { path, ...info };
      break;
    }
  }
  // A doc that was cited but landed outside the diff (written earlier, then edited) still counts:
  // the stage's job is a document on disk, not a document in this particular commit.
  if (chosen === undefined) {
    for (const path of citations(text)) {
      const file = path.split(":")[0] ?? "";
      if (!isDocPath(file)) continue;
      const info = await readIfPresent(cwd, file);
      if (info !== undefined && info.size >= 300) {
        chosen = { path: file, ...info };
        break;
      }
    }
  }
  const checks: GateCheck[] = [
    chosen === undefined
      ? {
          name: "设计文档落盘",
          // Outside a repository nothing can be observed, so say so instead of failing the stage: the
          // same rule the implement and test checks already follow.
          ok: !repo,
          hard: repo,
          detail: !repo
            ? "不在 git 仓库里，无法核验改动"
            : docs.length === 0
              ? `没有任何 .md 改动（改过：${touched.join(", ") || "无"}）`
              : `${docs.join(", ")} 存在但不足 300 字`,
        }
      : { name: "设计文档落盘", ok: true, hard: true, detail: `${chosen.path}（${Math.round(chosen.size / 100) / 10}k 字）` },
  ];
  const headings = chosen === undefined ? [] : DESIGN_HEADINGS.filter((heading) => chosen?.text.includes(heading));
  checks.push({
    name: "固定结构",
    ok: headings.length >= 3,
    hard: false,
    detail: `命中 ${headings.length}/${DESIGN_HEADINGS.length} 节${headings.length < 3 ? "，建议按 目标/非目标/方案/数据与接口/取舍/风险/验收标准 写" : ""}`,
  });
  return checks;
}

/**
 * What the diff says about the tests themselves. Weakening them is hard: the whole point of the
 * test stage is a suite that would notice a regression, and a suite can be made green by deleting
 * the part that would have gone red. Touching CI/lint config is only advice — a legitimate stage
 * may add a lint rule — but it is printed so the reviewer does not have to rediscover it.
 */
function cheatChecks(findings: CheatFinding[], repo: boolean): GateCheck[] {
  const weakened = findings.filter((finding) => finding.kind !== "config_tamper");
  const tampered = findings.filter((finding) => finding.kind === "config_tamper");
  return [
    {
      name: "测试没有被削弱",
      ok: weakened.length === 0 || !repo,
      hard: repo,
      detail: weakened.length === 0 ? undefined : describeFindings(weakened),
    },
    {
      name: "测试与 CI 配置未被改动",
      ok: tampered.length === 0,
      hard: false,
      detail: tampered.length === 0 ? undefined : `${describeFindings(tampered)}；确认必要再加回`,
    },
  ];
}

function checkImplement(touched: string[], text: string, repo: boolean, findings: CheatFinding[] = []): GateCheck[] {
  const checks: GateCheck[] = [
    {
      name: "代码有改动",
      ok: touched.length > 0 || !repo,
      hard: true,
      detail: touched.length > 0 ? `${touched.length} 个文件` : repo ? "工作区与阶段开始前完全一样" : "不在 git 仓库里，无法核验改动",
    },
  ];
  checks.push({
    name: "汇报带验证输出",
    ok: CHECK_EVIDENCE.test(text),
    hard: false,
    detail: CHECK_EVIDENCE.test(text) ? undefined : "没有看到命令、退出码或汇总行，只有自述",
  });
  checks.push(...cheatChecks(findings, repo));
  return checks;
}

function checkTest(touched: string[], text: string, repo: boolean, findings: CheatFinding[] = []): GateCheck[] {
  const tests = touched.filter(isTestPath);
  const checks: GateCheck[] = [
    {
      name: "测试文件有改动",
      ok: tests.length > 0 || !repo,
      hard: true,
      detail:
        tests.length > 0
          ? tests.slice(0, 3).join(", ")
          : repo
            ? `没有新增或修改测试文件（改过：${touched.join(", ") || "无"}）`
            : "不在 git 仓库里，无法核验改动",
    },
  ];
  const red = TESTS_RED.test(text);
  checks.push({
    name: "运行结果已汇报",
    ok: RUN_SUMMARY.test(text) && !red,
    hard: false,
    detail: red ? "汇报里有失败用例" : RUN_SUMMARY.test(text) ? undefined : "没有贴通过/失败数",
  });
  if (!red && TESTS_CLEAN.test(text) === false) {
    checks.push({ name: "测试是绿的", ok: false, hard: false, detail: "没有看到明确的通过结论" });
  }
  checks.push(...cheatChecks(findings, repo));
  return checks;
}

function checkReview(text: string): GateCheck[] {
  const cites = citations(text);
  const verdict = REVIEW_VERDICT.test(text);
  const claimsClean = /(通过|没问题)/.test(text) && !/(必须改)/.test(text);
  return [
    {
      // Flagging a problem without saying where it is leaves the next reader guessing, so that one
      // is hard; a review that says "通过" needs no citations to be usable.
      name: "问题带 文件:行",
      ok: cites.length > 0 || claimsClean,
      hard: !claimsClean,
      detail: cites.length > 0 ? `${cites.slice(0, 3).join(" ")}${cites.length > 3 ? " …" : ""}` : "没有一处位置引用",
    },
    {
      name: "无法确认的列为 UNKNOWN",
      ok: CITATION_OR_NONE.test(text),
      hard: false,
      detail: CITATION_OR_NONE.test(text) ? undefined : "建议显式写「无法从代码确认」的清单，别用推测填满",
    },
    { name: "有明确结论", ok: verdict, hard: false, detail: verdict ? undefined : "没有看到 必须改/建议改/通过" },
  ];
}

export async function evaluateGate(
  stage: GateStage,
  input: { cwd: string; touched: string[]; text: string; repo: boolean; diff?: string },
): Promise<GateCheck[]> {
  const findings = input.diff === undefined || input.diff.length === 0 ? [] : inspectDiff(input.diff);
  switch (stage) {
    case "feature-design":
      return checkDesign(input.cwd, input.touched, input.text, input.repo);
    case "feature-implement":
      return checkImplement(input.touched, input.text, input.repo, findings);
    case "feature-test":
      return checkTest(input.touched, input.text, input.repo, findings);
    case "feature-review":
      return checkReview(input.text);
  }
}

/** The contract as the design wrote it, plus the hashes taken when the stage started. */
export type FrozenContract = { cwd: string; paths: string[]; baseline: ContractHashes };

/**
 * The design's contract is checked after the fact as well as blocked at the tool: a shell command
 * can edit a file the guard never sees, and a stage that got past the guard still has to answer for
 * it. Blocking and checking are the same rule stated twice, which is what makes it hold.
 */
function checkContract(frozen: FrozenContract, after: ContractHashes): GateCheck {
  const changed = changedContracts(frozen.baseline, after);
  return {
    name: "冻结的契约文件未被改动",
    ok: changed.length === 0,
    hard: true,
    detail:
      changed.length === 0
        ? `${frozen.paths.length} 个`
        : `动了 ${changed.join(", ")}；契约由设计阶段改，实现去适配契约`,
  };
}

function line(check: GateCheck): string {
  return `${check.ok ? "✅" : check.hard ? "❌" : "⚠️"} ${check.name}${check.detail === undefined ? "" : `：${check.detail}`}`;
}

export function renderGate(result: GateResult): string {
  return `gate ${result.stage.replace("feature-", "")} ${result.ok ? "通过" : "未通过"}\n${result.lines.join("\n")}`;
}

async function runOnce(
  stage: GateStage,
  cwd: string,
  before: StageSnapshot,
  text: string,
  frozen?: FrozenContract,
): Promise<GateResult> {
  const after = await collectSnapshot(cwd);
  const touched = await touchedFiles(cwd, before, after);
  // Only the test-shaped stages can be cheated by a diff: design writes docs, review writes nothing.
  const diff = stage === "feature-test" || stage === "feature-implement" ? await stageDiff(cwd, before, after, touched) : "";
  const checks = await evaluateGate(stage, { cwd, touched, text, repo: before.repo && after.repo, diff });
  // Design is where a contract is written; review writes nothing. The stages in between are held to it.
  if (frozen !== undefined && (stage === "feature-implement" || stage === "feature-test")) {
    checks.push(checkContract(frozen, await contractHashes(frozen.cwd, frozen.paths)));
  }
  return {
    stage,
    ok: checks.every((check) => !check.hard || check.ok),
    checks,
    lines: checks.map(line),
    touched,
  };
}

/** What a stage is told when its own work fails the script's checks. */
export function repairMessage(result: GateResult): string {
  const failed = result.checks.filter((check) => check.hard && !check.ok);
  return `脚本核验没过：\n${failed.map((check) => `- ${check.name}${check.detail === undefined ? "" : `：${check.detail}`}`).join("\n")}\n把缺的部分补上，再按原来的汇报格式答一次；已经做完的部分不要重做。`;
}

/**
 * Gate one finished stage, with a single repair round: a stage that missed an artefact is usually
 * one message away from adding it, and failing the whole pipeline for that would be the gate being
 * wrong about what it knows.
 */
export async function gateStage(options: {
  stage: GateStage;
  cwd: string;
  before: StageSnapshot;
  text: string;
  ask?: (message: string) => Promise<string | undefined>;
  /** Set by the pipeline once the design froze a contract. */
  frozen?: FrozenContract;
}): Promise<{ result: GateResult; text: string }> {
  let text = options.text;
  let result = await runOnce(options.stage, options.cwd, options.before, text, options.frozen);
  if (!result.ok && options.ask !== undefined) {
    const more = await options.ask(repairMessage(result)).catch(() => undefined);
    if (more !== undefined && more.trim().length > 0) {
      text = more;
      result = await runOnce(options.stage, options.cwd, options.before, text, options.frozen);
    }
  }
  return { result, text };
}

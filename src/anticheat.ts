/**
 * A green suite can be bought: delete the assertion, skip the case, or loosen the config that runs
 * it. None of that shows up in the stage's own report, and all of it shows up in its diff — so the
 * gate reads the diff instead of the prose.
 *
 * Only the shapes worth blocking are reported: more assertion-looking lines removed than added in
 * the same test file, an added skip, a touched CI/lint config. A rewritten test that keeps as many
 * assertions, or a renamed case, passes — the scanner is a guard, not a reviewer.
 */

export type CheatKind = "test_skip" | "deleted_test" | "config_tamper";

export type CheatFinding = {
  kind: CheatKind;
  file: string;
  /** Line in the new file for additions, line in the old file for removals. */
  line?: number;
  snippet: string;
  reason: string;
};

/** Ways to make a test stop testing without failing: every language we gate in one list. */
const SKIP_PATTERNS = [
  "t.Skip(",
  "t.Skipf(",
  "t.SkipNow(",
  ".skip(",
  "xit(",
  "xdescribe(",
  "@pytest.mark.skip",
  "#[ignore]",
];

/** What an assertion or a case looks like, so removals can be counted against additions. */
const ASSERTION_PATTERNS = [
  "func Test",
  "t.Fatal",
  "t.Error",
  "assert.",
  "expect(",
  "it(",
  "test(",
];

const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//i;
const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(_test\.go$)|(Tests?\.java$)|(^|\/)test_[^/]+\.py$/;

/** Same rule the gate uses for "is this the stage's test change", kept here so a diff can be read alone. */
export function isTestFile(path: string): boolean {
  return TEST_DIR.test(path) || TEST_FILE.test(path);
}

/** Config a stage can change to make a red suite green without touching the code. */
function isCheckConfigFile(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  if (normalized.startsWith(".github/workflows/") || normalized.includes("/.github/workflows/")) return true;
  return /^\.?(golangci|eslint)/.test(base) || base === "biome.json" || base === "tsconfig.json";
}

function containsAny(text: string, patterns: string[]): boolean {
  return patterns.some((pattern) => text.includes(pattern));
}

/** `+++ b/src/x.ts` → `src/x.ts`; `+++ /dev/null` → undefined (a deletion). */
function newPath(line: string): string | undefined {
  const rest = line.slice(4).trim();
  if (rest === "/dev/null") return undefined;
  return rest.startsWith("b/") ? rest.slice(2) : rest;
}

/** `--- a/src/x.ts` → `src/x.ts`. */
function oldPath(line: string): string | undefined {
  const rest = line.slice(4).trim();
  if (rest === "/dev/null") return undefined;
  return rest.startsWith("a/") ? rest.slice(2) : rest;
}

function hunkStart(line: string): { oldLine: number; newLine: number } | undefined {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (match === null) return undefined;
  return { oldLine: Number(match[1]), newLine: Number(match[2]) };
}

/**
 * Read a unified diff (as `git diff` prints it) and return the changes that make a green suite
 * meaningless. Line numbers are tracked per side, so a finding points at the line a reviewer should
 * look at: the new file for an added skip, the old file for a removed assertion.
 */
export function inspectDiff(diffText: string): CheatFinding[] {
  const findings: CheatFinding[] = [];
  const addedAssertions = new Map<string, number>();
  const removedAssertions = new Map<string, { line: number; snippet: string }[]>();
  const flaggedConfig = new Set<string>();

  let file = "";
  let oldLine = 0;
  let newLine = 0;

  const flagConfig = (path: string, line: number, snippet: string) => {
    if (flaggedConfig.has(path)) return;
    flaggedConfig.add(path);
    findings.push({
      kind: "config_tamper",
      file: path,
      line,
      snippet,
      reason: "改动了 CI / lint / 测试脚本配置",
    });
  };

  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = "";
      continue;
    }
    if (raw.startsWith("--- ")) {
      // Kept for the `+++ /dev/null` case: deleting a file whole is also a removal.
      file = oldPath(raw) ?? "";
      continue;
    }
    if (raw.startsWith("+++ ")) {
      // A deletion arrives as `+++ /dev/null`; without this the assertions it removed are invisible.
      file = newPath(raw) ?? file;
      continue;
    }
    const hunk = hunkStart(raw);
    if (hunk !== undefined) {
      oldLine = hunk.oldLine;
      newLine = hunk.newLine;
      continue;
    }
    if (file === "") continue;

    const added = raw.startsWith("+");
    const removed = raw.startsWith("-");
    if (!added && !removed) {
      if (raw.startsWith(" ")) {
        oldLine++;
        newLine++;
      }
      // "\ No newline at end of file" and anything else: neither side advances.
      continue;
    }

    const code = raw.slice(1);
    const snippet = code.trim();
    const line = added ? newLine : oldLine;
    const looksLikeAssertion = containsAny(code, ASSERTION_PATTERNS);

    if (added) {
      newLine++;
      if (containsAny(code, SKIP_PATTERNS)) {
        findings.push({ kind: "test_skip", file, line, snippet, reason: "新增了跳过用例的写法" });
      }
      if (isTestFile(file) && looksLikeAssertion) {
        addedAssertions.set(file, (addedAssertions.get(file) ?? 0) + 1);
      }
    } else {
      oldLine++;
      if (isTestFile(file) && looksLikeAssertion) {
        const list = removedAssertions.get(file) ?? [];
        list.push({ line, snippet });
        removedAssertions.set(file, list);
      }
    }

    if (
      !flaggedConfig.has(file) &&
      (isCheckConfigFile(file) || (file.endsWith("package.json") && code.includes('"scripts"')))
    ) {
      flagConfig(file, line, snippet);
    }
  }

  for (const [path, removed] of removedAssertions) {
    const excess = removed.length - (addedAssertions.get(path) ?? 0);
    if (excess <= 0) continue;
    for (const item of removed.slice(0, excess)) {
      findings.push({
        kind: "deleted_test",
        file: path,
        line: item.line,
        snippet: item.snippet,
        reason: "删掉了用例/断言，没有等量补回",
      });
    }
  }

  return findings;
}

/** One line per finding for a gate report, capped so a large rewrite stays readable. */
export function describeFindings(findings: CheatFinding[], limit = 3): string {
  const head = findings
    .slice(0, limit)
    .map((finding) => `${finding.file}${finding.line === undefined ? "" : `:${finding.line}`} ${finding.reason}`)
    .join("；");
  return findings.length > limit ? `${head} …共 ${findings.length} 处` : head;
}

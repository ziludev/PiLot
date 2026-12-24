import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * Import direction, checked instead of remembered.
 *
 * A module graph has no compiler: nothing stops a leaf from importing the harness, and the cost is
 * a cycle that only shows up as a half-initialised module at runtime (or as a test that needs the
 * whole world to load one pure function). The lists below are the graph as it is today, written
 * down so that changing it is a deliberate edit here rather than an import added in passing.
 *
 * Adding an entry is fine — say why in the commit. Adding one by accident is the failure.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** Modules everything may depend on precisely because they depend on nothing here. */
const LEAVES = ["log.ts", "paths.ts", "ids.ts", "card-text.ts", "claims.ts", "alerts.ts", "ledger.ts", "anticheat.ts"];

/** The assembly layer: importing it loads the runtime, the models and every extension. */
const ASSEMBLY: Record<string, string[]> = {
  "harness.ts": [
    "cli.ts",
    "feishu/bridge.ts",
    "live.ts",
    "main.ts",
    "server/health.ts",
    "server/index.ts",
  ],
  "server/index.ts": ["main.ts"],
};

function list(dir = SRC, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return list(join(dir, entry.name), rel);
    return entry.name.endsWith(".ts") ? [rel] : [];
  });
}

/** Imports written relative to the importing file, normalised to `src/`-relative paths. */
function relativeImports(file: string): string[] {
  const text = readFileSync(join(SRC, file), "utf8");
  const found: string[] = [];
  for (const match of text.matchAll(/from\s+"((?:\.\.?\/)[^"]+)"/g)) {
    const specifier = match[1] ?? "";
    found.push(posix.normalize(posix.join(posix.dirname(file), specifier)));
  }
  return found;
}

const FILES = list();

test("the modules everything imports do not import anything back", () => {
  for (const leaf of LEAVES) {
    const imports = relativeImports(leaf);
    assert.ok(FILES.includes(leaf), `${leaf} 不见了，更新这条清单`);
    assert.deepEqual(imports, [], `${leaf} 应该是叶子模块，现在依赖 ${imports.join(", ")}`);
  }
});

test("only the listed files load the harness or the server", () => {
  for (const [target, allowed] of Object.entries(ASSEMBLY)) {
    const importers = FILES.filter((file) => file !== target && relativeImports(file).includes(target)).sort();
    assert.deepEqual(
      importers,
      [...allowed].sort(),
      `${target} 的导入方变了。要加就改 ASSEMBLY 并说明原因，别让它变成谁都能拉进来的公共依赖`,
    );
  }
});

test("nothing outside src/cli imports src/cli", () => {
  const offenders = FILES.filter(
    (file) => !file.startsWith("cli/") && relativeImports(file).some((target) => target.startsWith("cli/")),
  );
  assert.deepEqual(offenders, [], `CLI 模块只能在 CLI 入口里用：${offenders.join(", ")}`);
});

test("no source file reaches outside src", () => {
  const offenders: string[] = [];
  for (const file of FILES) {
    for (const target of relativeImports(file)) {
      if (target.startsWith("../")) offenders.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(offenders, [], `src 里的文件不许往仓库其他目录伸手：${offenders.join(" | ")}`);
});

/**
 * File-size ratchet: new or normal files stay at or under MAX_FILE_LINES. Files listed in
 * LINE_CEILINGS carry an explicit ceiling that can only shrink until they drop below the cap.
 */
const MAX_FILE_LINES = 1000;
const LINE_CEILINGS: Record<string, number> = {};

/**
 * runtime-ref.ts is a process-global back door around the ASSEMBLY boundary: only the listed
 * modules may import it. Adding a module here is a deliberate design decision, not an accident.
 */
const RUNTIME_REF_IMPORTERS = [
  "approval.ts",
  "check-guard.ts",
  "done.ts",
  "harness.ts",
  "history.ts",
  "pages.ts",
  "project-tools.ts",
  "retry-notice.ts",
  "routines.ts",
  "subagents.ts",
  "workflow.ts",
];

test("runtime-ref.ts is imported only by the listed modules", () => {
  const importers = FILES.filter((file) => file !== "runtime-ref.ts" && relativeImports(file).includes("runtime-ref.ts")).sort();
  assert.deepEqual(
    importers,
    [...RUNTIME_REF_IMPORTERS].sort(),
    "runtime-ref.ts 的导入方变了。新模块请走 harness 装配边界；确实要加就改 RUNTIME_REF_IMPORTERS 并说明原因",
  );
});

/**
 * Go file-size ratchet mirroring the TypeScript one. The four oversized tables/views carry an
 * explicit ceiling measured today; they may only shrink until Phase 4 splits them.
 */
const REPO = fileURLToPath(new URL("../", import.meta.url));
const MAX_GO_FILE_LINES = 800;
const GO_LINE_CEILINGS: Record<string, number> = {
  "client-go/internal/app/taskdetail.go": 1081,
  "client-go/internal/app/transcript.go": 1061,
  "client-go/internal/app/flow.go": 1004,
  "client-go/internal/app/rows.go": 944,
};

function goFiles(dir: string, prefix: string): string[] {
  return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return goFiles(join(dir, entry.name), rel);
    return entry.name.endsWith(".go") && !entry.name.endsWith("_test.go") ? [rel] : [];
  });
}

test("Go source files stay within the line-count ratchet", () => {
  const files = ["client-go", "feishu-gw", "agentctl"].flatMap((dir) => goFiles(dir, dir));
  const offenders: string[] = [];
  for (const file of files) {
    const lines = readFileSync(join(REPO, file), "utf8").split("\n").length - 1;
    const limit = GO_LINE_CEILINGS[file] ?? MAX_GO_FILE_LINES;
    if (lines > limit) offenders.push(`${file}: ${lines} > ${limit}`);
  }
  assert.deepEqual(offenders, [], `Go 文件行数超限（只许往下压，不许继续膨胀）：${offenders.join(" | ")}`);
});

test("source files stay within the line-count ratchet", () => {
  const offenders: string[] = [];
  for (const file of FILES) {
    const lines = readFileSync(join(SRC, file), "utf8").split("\n").length - 1;
    const limit = LINE_CEILINGS[file] ?? MAX_FILE_LINES;
    if (lines > limit) offenders.push(`${file}: ${lines} > ${limit}`);
  }
  assert.deepEqual(offenders, [], `文件行数超限（只许往下压，不许继续膨胀）：${offenders.join(" | ")}`);
});

test("nothing in src or tests imports the deprecated src/feishu.ts shim", () => {
  const offenders = FILES.filter((file) => file !== "feishu.ts" && relativeImports(file).includes("feishu.ts"));
  const testsDir = fileURLToPath(new URL(".", import.meta.url));
  for (const name of readdirSync(testsDir)) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(testsDir, name), "utf8");
    if (/from\s+"\.\.\/src\/feishu\.ts"/.test(text) || /import\("\.\.\/src\/feishu\.ts"\)/.test(text)) {
      offenders.push(`tests/${name} -> ../src/feishu.ts`);
    }
  }
  assert.deepEqual(offenders, [], `改用对应 src/feishu/*.ts 子模块，不再依赖 src/feishu.ts 壳文件：${offenders.join(", ")}`);
});

/**
 * Unsafe-cast ratchet: branded IDs convert through src/ids.ts instead of `as never` / `as unknown as`.
 * Ceiling only moves down.
 */
const MAX_UNSAFE_CASTS = 90;

test("unsafe type casts stay within the ratchet", () => {
  let total = 0;
  for (const file of FILES) {
    const text = readFileSync(join(SRC, file), "utf8");
    total += text.match(/\bas\s+(?:unknown\s+as|never)\b/g)?.length ?? 0;
  }
  assert.ok(
    total <= MAX_UNSAFE_CASTS,
    `src/ 中 as unknown as / as never 强转数 (${total}) 超过上限 ${MAX_UNSAFE_CASTS}，品牌 ID 请用 src/ids.ts`,
  );
});

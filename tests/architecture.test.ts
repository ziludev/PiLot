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
const LEAVES = [
  "log.ts",
  "paths.ts",
  "ids.ts",
  "core/card-text.ts",
  "core/claims.ts",
  "core/alerts.ts",
  "core/contract-hash.ts",
  "core/identity.ts",
  "core/memory-docs.ts",
  "core/project-docs.ts",
  "core/turn-lifecycle.ts",
  "extensions/ledger.ts",
  "core/anticheat.ts",
];

/** The assembly layer: importing it loads the runtime, the models and every extension. */
const ASSEMBLY: Record<string, string[]> = {
  "harness.ts": ["cli.ts", "main.ts"],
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
const MAX_FILE_LINES = 800;
const LINE_CEILINGS: Record<string, number> = {};

/**
 * runtime-ref.ts has been retired: extensions receive their narrow ExtensionHost at assembly time
 * instead of reaching through a process-global back door. Keep it gone.
 */
test("runtime-ref.ts stays retired with zero importers", () => {
  assert.ok(!FILES.includes("runtime-ref.ts"), "src/runtime-ref.ts 不能复活；请走 ExtensionHost 显式注入");
  const importers = FILES.filter((file) => relativeImports(file).includes("runtime-ref.ts")).sort();
  assert.deepEqual(
    importers,
    [],
    `禁止再导入 runtime-ref.ts：${importers.join(", ")}`,
  );
});

/**
 * Go *App method-count ratchet: keep new sub-domains on their own types instead of growing the
 * God object. Ceiling only moves down (was 493 before extracting findState/mentionState/usagePanel).
 */
const MAX_APP_METHODS = 458;

test("client-go *App method count stays within the ratchet", () => {
  const dir = join(REPO, "client-go/internal/app");
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".go") || entry.name.endsWith("_test.go")) continue;
    const text = readFileSync(join(dir, entry.name), "utf8");
    total += text.match(/^func \(a \*App\)/gm)?.length ?? 0;
    total += text.match(/^func \w+\([^)]*\*App\b/gm)?.length ?? 0;
  }
  assert.ok(
    total <= MAX_APP_METHODS,
    `client-go/internal/app 中 *App 方法/函数数 (${total}) 超过上限 ${MAX_APP_METHODS}，新逻辑请挂到独立子组件类型上`,
  );
});

test("only core/store-read.ts opens node:sqlite directly", () => {
  const offenders = FILES.filter((file) => {
    if (file === "core/store-read.ts") return false;
    const text = readFileSync(join(SRC, file), "utf8");
    return /from\s+"node:sqlite"/.test(text);
  });
  assert.deepEqual(offenders, [], `禁止绕过 core/store-read.ts 直接导入 node:sqlite：${offenders.join(", ")}`);
});

/**
 * Go file-size ratchet mirroring the TypeScript one: every non-test Go file stays at
 * MAX_GO_FILE_LINES, with no per-file exceptions.
 */
const REPO = fileURLToPath(new URL("../", import.meta.url));
const MAX_GO_FILE_LINES = 800;
const GO_LINE_CEILINGS: Record<string, number> = {};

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

/**
 * Unsafe-cast ratchet: branded IDs convert through src/ids.ts instead of `as never` / `as unknown as`.
 * Ceiling only moves down.
 */
const MAX_UNSAFE_CASTS = 47;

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

/** Non-type relative imports written relative to `file`, normalised to `src/`-relative paths. */
function runtimeRelativeImports(file: string): string[] {
  const text = readFileSync(join(SRC, file), "utf8");
  const found = new Set<string>();
  for (const match of text.matchAll(/^\s*(?:import|export)\s+([\s\S]*?)\s+from\s+"((?:\.\.?\/)[^"]+)"/gm)) {
    const clause = (match[1] ?? "").trim();
    if (clause.startsWith("type ")) continue;
    const specifier = match[2] ?? "";
    found.add(posix.normalize(posix.join(posix.dirname(file), specifier)));
  }
  return [...found].sort();
}

test("no runtime import cycles in src/", () => {
  const adj = new Map<string, string[]>();
  for (const file of FILES) adj.set(file, runtimeRelativeImports(file));
  const visited = new Set<string>();
  const active = new Set<string>();
  const stack: string[] = [];
  const cycles: string[] = [];

  const visit = (node: string): void => {
    visited.add(node);
    active.add(node);
    stack.push(node);
    for (const next of adj.get(node) ?? []) {
      if (active.has(next)) {
        cycles.push([...stack.slice(stack.indexOf(next)), next].join(" -> "));
      } else if (!visited.has(next) && adj.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    active.delete(node);
  };

  for (const file of FILES) {
    if (!visited.has(file)) visit(file);
  }
  assert.deepEqual(cycles, [], `src/ 存在运行时循环依赖：${cycles.join(" | ")}`);
});

/**
 * Strict layered DAG gate: zero cross-layer inversions allowed.
 */
const FORBIDDEN_LAYER_EDGES = new Set([
  "core->assembly",
  "core->channels",
  "core->extensions",
  "core->feishu",
  "core->runtime",
  "core->server",
  "extensions->assembly",
  "extensions->channels",
  "extensions->feishu",
  "extensions->server",
  "feishu->assembly",
  "feishu->channels",
  "runtime->assembly",
  "runtime->channels",
  "runtime->extensions",
  "runtime->feishu",
  "runtime->server",
  "server->assembly",
  "channels->assembly",
  "channels->feishu",
]);

function layerOf(relPath: string): string {
  const slash = relPath.indexOf("/");
  if (slash !== -1) return relPath.slice(0, slash);
  if (relPath === "harness.ts" || relPath === "harness-projects.ts" || relPath === "harness-threads.ts") {
    return "assembly";
  }
  return "";
}

test("layer import directions stay strictly acyclic and downward", () => {
  const forbidden: string[] = [];
  for (const file of FILES) {
    const fromLayer = layerOf(file);
    for (const target of new Set(relativeImports(file))) {
      const toLayer = layerOf(target);
      const edge = `${fromLayer}->${toLayer}`;
      if (FORBIDDEN_LAYER_EDGES.has(edge)) forbidden.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(
    forbidden.sort(),
    [],
    `禁止的跨层反向依赖（必须为 0）：${forbidden.sort().join(" | ")}`,
  );
});

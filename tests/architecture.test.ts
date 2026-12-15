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
const LEAVES = ["log.ts", "paths.ts", "card-text.ts", "claims.ts", "alerts.ts", "ledger.ts", "anticheat.ts"];

/** The assembly layer: importing it loads the runtime, the models and every extension. */
const ASSEMBLY: Record<string, string[]> = {
  "harness.ts": [
    "cli.ts",
    "feishu-bridge.ts",
    // Feishu modules are parts of the bridge assembly and need AgentRuntime types.
    "feishu-card-actions.ts",
    "feishu-commands.ts",
    "feishu-delivery.ts",
    "feishu-recovery.ts",
    "health.ts",
    "live.ts",
    "main.ts",
    "server.ts",
    // Server route modules receive runtime/context via ServerRouteContext.
    "server-admin.ts",
    "server-chat.ts",
    "server-context.ts",
    "server-git.ts",
    "server-ws.ts",
  ],
  "server.ts": ["main.ts"],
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

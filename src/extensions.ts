/**
 * The one list of what this agent is made of.
 *
 * Before this file the catalog was thirty `registry.install(...)` lines in the middle of `harness.ts`:
 * the boot order was the manifest, and answering "which extension gives the model `bash`" meant reading
 * 1090 lines. Now the order and the source file of every extension are one array, and boot checks the
 * array instead of trusting it — a duplicate name or a tool claimed twice is a boot error here, not a
 * turn that behaves oddly an hour later.
 *
 * Only `harness.ts` imports this: it needs the toolbox and MCP runtime to build the tools, and every
 * other module would be importing half the world to read a list.
 */
import { defineExtension, createRegistry, type Extension } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { traceExtension } from "./extensions/tracing.ts";
import { codingToolsFromToolbox } from "./toolbox/index.ts";
import type { Toolbox } from "./toolbox/client.ts";
import type { McpRuntime } from "./extensions/mcp.ts";
import { personalExtension } from "./extensions/personal.ts";
import { larkExtension } from "./extensions/lark-tools.ts";
import { skillsExtension } from "./extensions/skills.ts";
import { projectInstructionsExtension } from "./extensions/project-instructions.ts";
import { createCheckGuardExtension } from "./extensions/check-guard.ts";
import { memoryExtension } from "./extensions/memory.ts";
import { reminderExtension } from "./extensions/reminders.ts";
import { createRoutineExtension } from "./extensions/routines.ts";
import { createGuardExtension } from "./extensions/approval.ts";
import { contractExtension } from "./extensions/contract.ts";
import { diagnosticsExtension } from "./extensions/diagnostics.ts";
import { deferredExtension } from "./extensions/deferred.ts";
import { codemodeExtension } from "./extensions/codemode.ts";
import { titleExtension } from "./extensions/title.ts";
import { contextGuardExtension } from "./extensions/context-guard.ts";
import { turnLifecycleExtension } from "./extensions/turn-lifecycle.ts";
import { snapshotExtension } from "./extensions/turn-snapshot.ts";
import { stallExtension } from "./extensions/stall.ts";
import { batchingExtension } from "./extensions/batching.ts";
import { rulesExtension } from "./extensions/rules.ts";
import { ledgerExtension } from "./extensions/ledger.ts";
import { handoffExtension } from "./extensions/handoff.ts";
import { createHistoryExtension } from "./extensions/history.ts";
import { pagesExtension } from "./extensions/pages.ts";
import { viewsExtension } from "./extensions/views.ts";
import { retryNoticeExtension } from "./extensions/retry-notice.ts";
import { turnLogExtension } from "./extensions/turn-log.ts";
import { createSubagentExtension } from "./extensions/subagents.ts";
import { createProjectExtension } from "./extensions/project-tools.ts";
import { createDoneExtension } from "./extensions/done.ts";
import { clarifyExtension } from "./extensions/clarify.ts";
import { createWorkflowExtension } from "./extensions/workflow.ts";
import { UsageSampler } from "./extensions/usage-days.ts";
import { DailyDigest } from "./extensions/digest.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./log.ts";
import type { ExtensionHost } from "./runtime-types.ts";

type Registry = ReturnType<typeof createRegistry>;

/** What an install needs from the world: the tool process, MCP, and the narrow host lookup. */
export type InstallDeps = {
  toolbox: Toolbox;
  mcp: Pick<McpRuntime, "extension">;
  host: ExtensionHost;
};

/** One catalog row: the file it lives in and the extension to install. */
export type CatalogItem = {
  file: string;
  extension: Extension;
};

/**
 * The boot order, and the reason it is an array instead of thirty statements.
 *
 * Order still matters: `instrumentRegistry` runs before the first install so every tool becomes a
 * span; `guard` is installed before the tools it wraps; `tool-search` comes after the tools it
 * makes discoverable. The array keeps that order visible in one screen.
 */
export function catalog(deps: InstallDeps): CatalogItem[] {
  return [
    { file: "extensions/tracing.ts", extension: traceExtension },
    { file: "toolbox/index.ts", extension: codingToolsFromToolbox(deps.toolbox) },
    { file: "extensions/personal.ts", extension: personalExtension },
    { file: "extensions/lark-tools.ts", extension: larkExtension },
    { file: "extensions/skills.ts", extension: skillsExtension },
    { file: "extensions/project-instructions.ts", extension: projectInstructionsExtension },
    { file: "extensions/check-guard.ts", extension: createCheckGuardExtension(deps.host) },
    { file: "extensions/memory.ts", extension: memoryExtension },
    { file: "extensions/reminders.ts", extension: reminderExtension },
    { file: "extensions/routines.ts", extension: createRoutineExtension(deps.host) },
    { file: "extensions/approval.ts", extension: createGuardExtension(deps.host) },
    // 契约先行：只有设计阶段冻结了文件的子会话才真的会拦，普通会话无感。
    { file: "extensions/contract.ts", extension: contractExtension },
    { file: "extensions/diagnostics.ts", extension: diagnosticsExtension },
    // Deferred tools are installed but not offered; this is how the model finds them again.
    { file: "pi-durable/tool-search", extension: createToolSearchExtension() },
    { file: "extensions/deferred.ts", extension: deferredExtension },
    { file: "extensions/codemode.ts", extension: codemodeExtension },
    { file: "extensions/title.ts", extension: titleExtension },
    { file: "extensions/context-guard.ts", extension: contextGuardExtension },
    { file: "extensions/turn-lifecycle.ts", extension: turnLifecycleExtension },
    { file: "extensions/turn-snapshot.ts", extension: snapshotExtension },
    { file: "extensions/stall.ts", extension: stallExtension },
    { file: "extensions/batching.ts", extension: batchingExtension },
    { file: "extensions/rules.ts", extension: rulesExtension },
    { file: "extensions/ledger.ts", extension: ledgerExtension },
    { file: "extensions/handoff.ts", extension: handoffExtension },
    { file: "extensions/history.ts", extension: createHistoryExtension(deps.host) },
    { file: "extensions/pages.ts", extension: pagesExtension },
    { file: "extensions/views.ts", extension: viewsExtension },
    { file: "extensions/retry-notice.ts", extension: retryNoticeExtension },
    { file: "extensions/turn-log.ts", extension: turnLogExtension },
    { file: "extensions/subagents.ts", extension: createSubagentExtension(deps.host) },
    { file: "extensions/project-tools.ts", extension: createProjectExtension(deps.host) },
    { file: "extensions/done.ts", extension: createDoneExtension(deps.host) },
    { file: "extensions/clarify.ts", extension: clarifyExtension },
    { file: "extensions/workflow.ts", extension: createWorkflowExtension(deps.host) },
    { file: "extensions/usage-days.ts", extension: defineExtension({ name: "usage-sampler", tasks: [UsageSampler] }) },
    { file: "extensions/digest.ts", extension: defineExtension({ name: "digest", tasks: [DailyDigest] }) },
    ...(deps.mcp.extension === undefined ? [] : [{ file: "extensions/mcp.ts", extension: deps.mcp.extension }]),
  ];
}

export type CatalogProblem = { kind: "duplicate-name" | "duplicate-tool"; value: string; files: string[] };

/**
 * Two extensions with one name make `enabled` ambiguous (the chat switch names extensions, not
 * objects); one tool name in two extensions makes the model see whichever was installed first and
 * the guard wrap the other. Both are cheap to detect and expensive to debug, so boot refuses them.
 */
export function validateCatalog(items: readonly CatalogItem[]): CatalogProblem[] {
  const names = new Map<string, string[]>();
  const tools = new Map<string, string[]>();
  for (const item of items) {
    const name = item.extension.name;
    names.set(name, [...(names.get(name) ?? []), item.file]);
    for (const tool of item.extension.tools ?? []) {
      const toolName = String((tool as { name?: string }).name ?? "");
      if (toolName === "") continue;
      tools.set(toolName, [...(tools.get(toolName) ?? []), `${item.file} (${name})`]);
    }
  }
  const problems: CatalogProblem[] = [];
  for (const [name, files] of names) {
    if (files.length > 1) problems.push({ kind: "duplicate-name", value: name, files });
  }
  for (const [name, files] of tools) {
    if (files.length > 1) problems.push({ kind: "duplicate-tool", value: name, files });
  }
  return problems;
}

export type InstalledExtension = {
  name: string;
  file: string;
  tools: string[];
  sections: number;
  hooks: number;
  tasks: number;
};

/** Install the catalog, refusing a catalog that cannot mean one thing. */
export function installExtensions(registry: Registry, deps: InstallDeps): InstalledExtension[] {
  const items = catalog(deps);
  const problems = validateCatalog(items);
  if (problems.length > 0) {
    const lines = problems.map((problem) => {
      const what = problem.kind === "duplicate-name" ? "扩展名" : "工具名";
      return `${what} ${problem.value} 被声明了 ${problem.files.length} 次：${problem.files.join(" / ")}`;
    });
    throw new Error(`扩展清单有冲突，拒绝启动：\n  ${lines.join("\n  ")}`);
  }
  for (const item of items) registry.install(item.extension);
  const rows = items.map((item) => ({
    name: item.extension.name,
    file: item.file,
    tools: (item.extension.tools ?? []).map((tool) => String((tool as { name?: string }).name ?? "")),
    sections: (item.extension.sections ?? []).length,
    hooks: (item.extension.hooks ?? []).length,
    tasks: (item.extension.tasks ?? []).length,
  }));
  log("extensions", `installed ${rows.length}`, rows.map((row) => row.name).join(","));
  return rows;
}

/**
 * The catalog as boot saw it, on disk for `durable extensions`.
 *
 * The registry cannot be rebuilt without models, MCP and the toolbox, so a CLI that wants the list
 * reads this instead of booting a second runtime against the same storage. Missing file = "start the
 * agent once", which is the truth and not an error.
 */
export function writeManifest(dir: string, rows: readonly InstalledExtension[], at = new Date()): string {
  const file = join(dir, "extensions.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ at: at.toISOString(), extensions: rows }, null, 2)}\n`);
  return file;
}

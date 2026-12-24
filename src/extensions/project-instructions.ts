import { stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { config } from "../config.ts";
import { logError } from "../log.ts";

/**
 * Project instructions worth loading: the same files coding agents read (`AGENTS.md`, plus
 * `CLAUDE.md` where a repo still has one). PiLot itself never read these before, so every project
 * chat started from zero while Claude Code / Codex got the repo's build commands and boundaries.
 *
 * Rules follow Claude Code closely enough not to surprise anyone:
 * - walk up from the conversation's cwd (the worktree, so a gitignored AGENTS.md in the main
 *   checkout is still found when it is an ancestor);
 * - `AGENTS.md` before `CLAUDE.md` in the same directory, deduplicated by path and content;
 * - a line that is only `@path` is an import (relative to the file, `~/` allowed), depth <= 3;
 * - capped per file and in total: an oversized instruction file must not eat the context window.
 */

const FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_DEPTH = 3;
const MAX_FILE_BYTES = 16_000;
const MAX_TOTAL_CHARS = 24_000;
const MAX_DIRS = 12;

export type InstructionFile = { path: string; body: string };

const MAX_CACHE_ENTRIES = 64;

/** Small mtime cache: every request renders the section, but these files rarely change. */
const cache = new Map<string, { mtimeMs: number; size: number; body: string }>();

async function readCached(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    const hit = cache.get(path);
    if (hit !== undefined && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.body;
    const raw = await readFile(path, "utf8");
    const body = raw.length > MAX_FILE_BYTES
      ? `${raw.slice(0, MAX_FILE_BYTES)}\n…（${path} 超过 ${MAX_FILE_BYTES} 字符，已截断）`
      : raw;
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(path)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, body });
    return body;
  } catch {
    return undefined;
  }
}

function expandImport(fromFile: string, target: string): string {
  const cleaned = target.trim().replace(/^["']|["']$/g, "");
  if (cleaned === "~") return homedir();
  if (cleaned.startsWith("~/")) return join(homedir(), cleaned.slice(2));
  return isAbsolute(cleaned) ? cleaned : resolve(dirname(fromFile), cleaned);
}

function directoriesFrom(cwd: string): string[] {
  const home = homedir();
  const dirs: string[] = [];
  let dir = resolve(cwd);
  for (let i = 0; i < MAX_DIRS; i += 1) {
    dirs.push(dir);
    if (dir === home) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

/**
 * Reads one file and expands `@path` import lines in place. `seen` makes imports and the walk-up
 * share one dedupe set, so `CLAUDE.md` containing only `@AGENTS.md` contributes nothing twice.
 */
async function readWithImports(
  path: string,
  depth: number,
  seen: Set<string>,
): Promise<InstructionFile | undefined> {
  const key = resolve(path);
  if (seen.has(key)) return undefined;
  const raw = await readCached(key);
  if (raw === undefined) return undefined;
  seen.add(key);
  if (depth >= MAX_DEPTH) return { path: key, body: raw };
  const lines = raw.split("\n");
  const out: string[] = [];
  let changed = false;
  for (const line of lines) {
    const hit = /^\s*@([^\s]+)\s*$/.exec(line);
    if (hit === null) {
      out.push(line);
      continue;
    }
    const target = expandImport(key, hit[1] ?? "");
    if (seen.has(resolve(target))) {
      // Already injected from the walk (AGENTS.md before CLAUDE.md) — drop the pointer line.
      changed = true;
      continue;
    }
    const imported = await readWithImports(target, depth + 1, seen);
    if (imported === undefined) {
      out.push(line);
      continue;
    }
    changed = true;
    out.push(imported.body);
  }
  const body = changed ? out.join("\n") : raw;
  if (body.trim().length === 0) return undefined;
  return { path: key, body };
}

/** All instruction files that apply to a conversation whose cwd is `cwd`, nearest first. */
export async function collectInstructions(cwd: string): Promise<InstructionFile[]> {
  if (process.env.AGENT_PROJECT_INSTRUCTIONS === "0") return [];
  const seen = new Set<string>();
  const found: InstructionFile[] = [];
  for (const dir of directoriesFrom(cwd)) {
    for (const name of FILE_NAMES) {
      const file = await readWithImports(join(dir, name), 0, seen);
      if (file !== undefined && file.body.trim().length > 0) found.push(file);
    }
  }
  return found;
}

/** The prompt section text, or undefined when no instruction file applies. */
export async function renderInstructions(cwd: string): Promise<string | undefined> {
  const files = await collectInstructions(cwd);
  if (files.length === 0) return undefined;
  const parts: string[] = [];
  let used = 0;
  let truncated = false;
  for (const file of files) {
    const header = `# 项目指令 \`${file.path}\``;
    const body = file.body.trim();
    const remaining = MAX_TOTAL_CHARS - used - header.length - 2;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const piece = body.length > remaining ? `${body.slice(0, remaining)}\n…（已截断）` : body;
    parts.push(`${header}\n${piece}`);
    used += header.length + piece.length + 2;
    if (piece.length < body.length) {
      truncated = true;
      break;
    }
  }
  if (truncated) parts.push(`（项目指令超过 ${MAX_TOTAL_CHARS} 字符上限，后面未注入）`);
  return [
    "本仓库的项目指令（AGENTS.md / CLAUDE.md）：照它做；与全局习惯冲突时以项目指令为准。",
    ...parts,
  ].join("\n\n");
}

const instructionSection = section("project_instructions", async (input) => {
  const cwd = input.agent.cwd !== undefined && input.agent.cwd.length > 0 ? input.agent.cwd : config.workspace;
  return renderInstructions(cwd).catch((error: unknown) => {
    logError("project-instructions", "render project instructions failed", error);
    return undefined;
  });
});

export const projectInstructionsExtension = defineExtension({
  name: "project-instructions",
  sections: [instructionSection],
});

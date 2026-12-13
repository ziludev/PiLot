/**
 * Where everything the agent writes lives, in one place.
 *
 * Before this file the answer was spread over `config.ts` (workspace, db, toolbox socket), the launchd
 * plists (logs), `agentctl` (backups, log paths) and a dozen `homedir()` calls — so "how do I move the
 * data to another disk" had no single answer, and a cleanup script had no way to ask what it may touch.
 * The list below is that answer; `durable paths` prints it, `durable doctor` checks who owns it.
 *
 * This is a leaf: it imports nothing from src, because `config.ts` imports it and everything imports
 * `config.ts`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** `~` expansion plus relative-to-cwd resolution, the same rule the old config helpers used. */
export function expandPath(raw: string, cwd = process.cwd()): string {
  const expanded = raw.startsWith("~") ? `${homedir()}${raw.slice(1)}` : raw;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

const ALWAYS_FROM_FILE = new Set(["FEISHU_APP_ID", "FEISHU_APP_SECRET"]);

/**
 * Loads `.env` with precedence over the ambient environment.
 * Node's `--env-file` never overrides an already-exported variable, so a stale
 * `FEISHU_APP_ID` in the shell silently pointed this bridge at another app.
 */
export function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key in process.env && !ALWAYS_FROM_FILE.has(key)) continue; // explicit env wins (tests, CI)
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && /^(".*"|'.*')$/s.test(value)) value = value.slice(1, -1);
    process.env[key] = value;
  }
}

/** The checkout this file lives in; `PI_DURABLE_HOME` moves it (tests, a second install). */
export const ROOT = expandPath(process.env.PI_DURABLE_HOME ?? join(import.meta.dirname, ".."));

// Before the first read: `.env` decides where the database goes.
loadDotEnv(join(ROOT, ".env"));

type Resolved = { path: string; env?: string };

/** An env value wins and resolves against cwd (that is what it always meant); a default is absolute. */
function take(envName: string, fallback: string): Resolved {
  const raw = (process.env[envName] ?? "").trim();
  if (raw.length > 0) return { path: expandPath(raw), env: envName };
  return { path: fallback };
}

const db = take("AGENT_DB", join(ROOT, ".data", "agent.sqlite"));
const data = dirname(db.path);
const config = { path: ROOT };
const workspace = take("AGENT_WORKSPACE", join(ROOT, "workspace"));
const logs = { path: join(ROOT, "logs") };
const cache = { path: join(data, "cache") };
const backups = take("BACKUP_DIR", join(ROOT, "backups"));
const toolboxBin = take("AGENT_TOOLBOX_BIN", join(ROOT, "toolbox-go", "bin", "toolbox"));
const toolboxSocket = take("AGENT_TOOLBOX_SOCKET", join(data, "toolbox.sock"));

/** The values the runtime reads. Anything that needs a path should take it from here. */
export const paths = {
  root: ROOT,
  /** `.env`, `mcp.json` — read but never written by a turn. */
  config: config.path,
  /** Everything that must be kept: database, snapshots, logs index, sockets. */
  data,
  db: db.path,
  workspace: workspace.path,
  /** launchd's stdout/stderr land here. */
  logs: logs.path,
  /** Safe to delete: rebuilt on demand. */
  cache: cache.path,
  backups: backups.path,
  toolboxBin: toolboxBin.path,
  toolboxSocket: toolboxSocket.path,
} as const;

export type PathRole = "config" | "data" | "workspace" | "logs" | "cache" | "backups" | "runtime";

export type PathKind = "dir" | "file" | "socket";

export type PathRow = {
  name: string;
  path: string;
  role: PathRole;
  kind: PathKind;
  /** The variable that would move it, when there is one. */
  env?: string;
  /** False when the value came from the default and no variable overrides it. */
  overridden: boolean;
};

/** The printable list. Order is `durable paths` order: keep → delete → config. */
export const PATH_ROWS: readonly PathRow[] = [
  { name: "db", path: paths.db, role: "data", kind: "file", env: db.env, overridden: db.env !== undefined },
  { name: "data", path: paths.data, role: "data", kind: "dir", env: "AGENT_DB", overridden: db.env !== undefined },
  { name: "workspace", path: paths.workspace, role: "workspace", kind: "dir", env: workspace.env, overridden: workspace.env !== undefined },
  { name: "logs", path: paths.logs, role: "logs", kind: "dir", overridden: false },
  { name: "backups", path: paths.backups, role: "backups", kind: "dir", env: backups.env, overridden: backups.env !== undefined },
  { name: "cache", path: paths.cache, role: "cache", kind: "dir", overridden: false },
  { name: "toolbox", path: paths.toolboxBin, role: "runtime", kind: "file", env: toolboxBin.env, overridden: toolboxBin.env !== undefined },
  {
    name: "toolbox socket",
    path: paths.toolboxSocket,
    role: "runtime",
    kind: "socket",
    env: toolboxSocket.env,
    overridden: toolboxSocket.env !== undefined,
  },
  { name: "config", path: paths.config, role: "config", kind: "dir", overridden: false },
];

export type PathProblem =
  | "not-a-directory"
  | "not-a-file"
  | "foreign-owner"
  | "world-writable"
  | "not-writable";

export type PathCheck = PathRow & { exists: boolean; problems: PathProblem[] };

/**
 * What is wrong with one path, judged without fixing anything.
 *
 * Missing is not a problem: most of these are created on first boot, and a report that cries wolf on a
 * fresh install is a report nobody reads. Owner and mode are checked because a directory another user
 * can write is how the storage lock stops meaning anything.
 */
export function inspectPath(row: PathRow, uid = userInfo().uid): PathCheck {
  const problems: PathProblem[] = [];
  const stat = statSync(row.path, { throwIfNoEntry: false });
  if (stat === undefined) return { ...row, exists: false, problems };
  if (stat.uid !== uid) problems.push("foreign-owner");
  if (row.kind === "socket") return { ...row, exists: true, problems };
  if (row.kind === "file") {
    return { ...row, exists: true, problems: stat.isFile() ? problems : [...problems, "not-a-file"] };
  }
  if (!stat.isDirectory()) return { ...row, exists: true, problems: [...problems, "not-a-directory"] };
  if ((stat.mode & 0o002) !== 0) problems.push("world-writable");
  const mode = stat.mode & 0o777;
  const canWrite = stat.uid === uid ? (mode & 0o200) !== 0 : (mode & 0o002) !== 0;
  if (!canWrite) problems.push("not-writable");
  return { ...row, exists: true, problems };
}

export function inspectPaths(uid = userInfo().uid): PathCheck[] {
  return PATH_ROWS.map((row) => inspectPath(row, uid));
}

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Loads `.env` with precedence over the ambient environment.
 * Node's `--env-file` never overrides an already-exported variable, so a stale
 * `FEISHU_APP_ID` in the shell silently pointed this bridge at another app.
 */
/** Credentials must follow .env: a stale exported app id silently pointed at another app. */
const ALWAYS_FROM_FILE = new Set(["FEISHU_APP_ID", "FEISHU_APP_SECRET"]);

function loadDotEnv(file = resolve(process.cwd(), ".env")): void {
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

loadDotEnv();

function list(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw === "1" || raw.toLowerCase() === "true";
}

function num(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** Absolute path helper: relative env values resolve against the process cwd. */
function path(name: string, fallback: string): string {
  return onePath(process.env[name] || fallback);
}

function onePath(raw: string): string {
  const expanded = raw.startsWith("~") ? `${homedir()}${raw.slice(1)}` : raw;
  return isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
}

/** Same expansion for a comma-separated list; order matters (first wins on name clashes). */
function paths(name: string, fallback: string[]): string[] {
  const raw = (process.env[name] ?? "").trim();
  const values = raw.length > 0 ? raw.split(",") : fallback;
  return values.map((value) => value.trim()).filter((value) => value.length > 0).map(onePath);
}

export const config = {
  feishu: {
    appId: process.env.FEISHU_APP_ID ?? "",
    appSecret: process.env.FEISHU_APP_SECRET ?? "",
    allowedChatIds: list("FEISHU_ALLOWED_CHAT_IDS"),
    allowedSenderIds: list("FEISHU_ALLOWED_SENDER_IDS"),
    /** The name the prompt calls the owner; behaviour never depends on it. */
    // `.env.example` ships the key with an empty value, so `??` would keep the empty string and the
    // cards would read " 拒绝了这次操作".
    ownerName: (process.env.AGENT_OWNER_NAME ?? "").trim() || "主人",
    mentionsOnly: bool("FEISHU_MENTIONS_ONLY", true),
    /**
     * Threading: "auto" answers in a topic when the asker @s the bot or the message
     * already sits in one, so a group timeline is not pushed aside by an answer nobody
     * else asked for; "always" forces it, "never" keeps everything in the timeline.
     * Feishu collapses a topic behind "N 条回复" in a normal group, so "never" is the
     * choice when answers should be visible without a click.
     */
    replyInThread: (process.env.FEISHU_REPLY_IN_THREAD ?? "auto") as "auto" | "always" | "never",
    /**
     * A finished answer only patches the existing card, and Feishu does not notify on a
     * patch — so after a long run the owner may never learn it finished. Past this many
     * seconds, send one short message so Feishu raises a real notification. 0 disables.
     */
    donePingSeconds: Number(process.env.FEISHU_DONE_PING_SECONDS ?? "45"),
    /** Quiet hours (`HH:MM-HH:MM` in Asia/Shanghai, or `off`) during which done-pings stay silent. */
    quietHours: process.env.FEISHU_QUIET_HOURS ?? "22:00-08:00",
    /** Mention the asker in the reply, so it is clear who is being answered. */
    mentionSender: bool("FEISHU_MENTION_SENDER", true),
  },
  model: {
    provider: process.env.AGENT_PROVIDER ?? "magpie",
    // Pinned model id on purpose: routing groups (auto/*, group/*) pick a different
    // backend per request, which makes the same task succeed one day and fail the next.
    modelId: process.env.AGENT_MODEL ?? "vendor/model-name",
  },
  thinkingLevel: (process.env.AGENT_THINKING ?? "high") as
    | "off"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max",
  workspace: path("AGENT_WORKSPACE", "./workspace"),
  dbPath: path("AGENT_DB", "./.data/agent.sqlite"),
  /**
   * Tool-call turns one submission may take.
   *
   * This is a runaway guard, not a size limit: its job is to stop a model that is stuck in a loop,
   * and a loop shows up as hundreds of identical calls within minutes, not as eighty. Twice it was
   * mistaken for a budget — 40 then 80 — and both times it cut off ordinary work (a diagnosis that
   * had to read three systems; a refactor that had to edit, build and test in a circle). The real
   * work here runs 100-150 calls, so the ceiling sits well above it and money is handled by
   * `dailyBudgetUsd` instead.
   */
  maxTurns: num("AGENT_MAX_TURNS", 240),
  /** USD per day across every chat; 0 or less means unlimited. The turn ceiling is not a money guard. */
  dailyBudgetUsd: num("AGENT_DAILY_BUDGET_USD", 0),
  /**
   * Per-request provider settings, 0 = leave the provider's default. A flaky gateway is a reason to
   * raise the timeout; a rate-limited one is a reason to raise the retries.
   */
  stream: {
    timeoutMs: num("AGENT_STREAM_TIMEOUT_MS", 0),
    maxRetries: num("AGENT_STREAM_RETRIES", 0),
  },
  /** MCP servers: JSON file with { "servers": { name: {...} } }. Empty = none. */
  mcpConfig: process.env.AGENT_MCP_CONFIG ?? "./mcp.json",
  /** Skill folders holding <name>/SKILL.md; project dirs first so they win name clashes. */
  skills: {
    // Same places pi itself reads, plus Claude Code's directory: a skill installed
    // for one surface should be visible to the other. Project dirs come first.
    dirs: paths("AGENT_SKILLS_DIRS", [
      "./.pi/skills",
      "./.agents/skills",
      "~/.pi/agent/skills",
      "~/.agents/skills",
      "~/.claude/skills",
      "./workspace/skills",
    ]),
  },
  /** Local client bridge (desktop app). Port 0 disables it. */
  http: {
    port: num("AGENT_HTTP_PORT", 8787),
    host: process.env.AGENT_HTTP_HOST ?? "127.0.0.1",
    token: process.env.AGENT_HTTP_TOKEN ?? "",
  },
  /** auto = one git worktree per conversation; off = everyone shares the workspace. */
  worktree: (process.env.AGENT_WORKTREE ?? "auto") as "auto" | "off",
  /** Days of inactivity after which a clean, unmerged-free worktree is reclaimed; 0 disables. */
  worktreeIdleDays: (() => {
    const raw = process.env.AGENT_WORKTREE_IDLE_DAYS;
    if (raw === undefined || raw.trim() === "") return 7;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 7;
  })(),
  /**
   * Where the toolbox binary lives; `bash`, `read`, `write` and `edit` all run in that process.
   * A missing or unbuildable binary fails the boot, since there is nothing to fall back to.
   */
  toolbox: {
    bin: process.env.AGENT_TOOLBOX_BIN ?? "toolbox-go/bin/toolbox",
    /** The socket lives beside the database: one data directory per agent. */
    socketPath: join(dirname(path("AGENT_DB", "./.data/agent.sqlite")), "toolbox.sock"),
  },
  asr: {
    mode: (process.env.AGENT_ASR ?? "auto") as "auto" | "off",
    whisper: process.env.AGENT_ASR_WHISPER ?? "whisper",
    ffmpeg: process.env.AGENT_ASR_FFMPEG ?? "ffmpeg",
    model: process.env.AGENT_ASR_MODEL ?? "base",
    /** Explicit .pt path; skips the cache lookup (useful when the download lives elsewhere). */
    modelPath: process.env.AGENT_ASR_MODEL_PATH ?? "",
    language: process.env.AGENT_ASR_LANG ?? "zh",
  },
  /** One message a day for `/digest`; "off" keeps the task terminal and silent. */
  digestAt: process.env.AGENT_DIGEST_AT ?? "08:30",
  magpie: {
    baseUrl: process.env.MAGPIE_BASE_URL ?? "http://127.0.0.1:3425/v1",
    apiKey: process.env.MAGPIE_API_KEY ?? "magpie",
  },
} as const;

/**
 * Removes the named variables from an environment object and returns the ones it removed.
 * Kept separate from the call below so a test can prove what is dropped without loading .env.
 */
export function dropSecrets(env: Record<string, string | undefined>, names: readonly string[]): string[] {
  const dropped: string[] = [];
  for (const name of names) {
    if (env[name] === undefined) continue;
    delete env[name];
    dropped.push(name);
  }
  return dropped;
}

/**
 * The values above are captured into `config`; the environment copies go away. Everything this
 * process starts inherits the environment — bash, MCP servers, the aliyun CLI — so a secret that
 * stays in it is one `env` away from a transcript, and one prompt injection away from leaving.
 * Scrubbing here keeps the credentials working (config already holds them) while making the
 * process unable to print them back.
 */
const CAPTURED_SECRETS = ["FEISHU_APP_SECRET", "MAGPIE_API_KEY", "AGENT_HTTP_TOKEN"] as const;
dropSecrets(process.env, CAPTURED_SECRETS);

export function requireFeishuCredentials(): { appId: string; appSecret: string } {
  const { appId, appSecret } = config.feishu;
  if (!appId || !appSecret) {
    throw new Error("FEISHU_APP_ID / FEISHU_APP_SECRET are required to run the Feishu bridge");
  }
  return { appId, appSecret };
}

/**
 * The owner is not optional: without one every sender counts as the owner, which is how an
 * empty allowlist turned into "anyone in the group may rewrite your repo".
 */
export function requireFeishuOwner(): string[] {
  const owners = config.feishu.allowedSenderIds;
  if (owners.length === 0) {
    throw new Error(
      "FEISHU_ALLOWED_SENDER_IDS is empty: your own open_id must be listed, or every group member counts as you. " +
        "Run `durable doctor` to see what is missing.",
    );
  }
  return owners;
}

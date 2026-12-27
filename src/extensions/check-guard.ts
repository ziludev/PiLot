import { existsSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  defineExtension,
  defineTask,
  hook,
  GenerationTask,
  hookTask,
  ToolTask,
  type HookApi,
  type HookTask,
  type RunningTask,
  type YieldDecision,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExtensionHost } from "../runtime-types.ts";
import { onTurnFinally, onTurnStart } from "./turn-lifecycle.ts";
import { settle } from "../core/settle.ts";
import { log, logError } from "../log.ts";
import { idNumber } from "../ids.ts";

/**
 * The Stop-hook equivalent for PiLot: when the model yields a final answer in a repo that ships
 * `scripts/check.sh`, run it before letting the answer stand. A red check hands the tail of the
 * output back to the model as a continuation (same run, not a new user turn); after
 * MAX_ATTEMPTS the answer is allowed through so a broken check can never trap a conversation.
 *
 * Only runs when the turn actually edited a file (write/edit tool): repo Q&A should not pay for a
 * gradle run just because the checkout has a check script. `AGENT_CHECK_HOOK=0` disables it.
 */

const DEFAULT_SCRIPT = "scripts/check.sh";
const MAX_ATTEMPTS = Number(process.env.AGENT_CHECK_ATTEMPTS) > 0 ? Number(process.env.AGENT_CHECK_ATTEMPTS) : 3;
const TIMEOUT_MS = Number(process.env.AGENT_CHECK_TIMEOUT_MS) > 0 ? Number(process.env.AGENT_CHECK_TIMEOUT_MS) : 600_000;
const MAX_OUTPUT_CHARS = 4_000;

const edits = new Set<number>();
const attempts = new Map<number, number>();

onTurnStart((conversationId) => {
  edits.delete(conversationId);
  attempts.delete(conversationId);
});
onTurnFinally((conversationId) => {
  edits.delete(conversationId);
  attempts.delete(conversationId);
});

/** Absolute path of the repo's check script, when the checkout has one. */
export function checkScriptIn(cwd: string): string | undefined {
  if (process.env.AGENT_CHECK_HOOK === "0") return undefined;
  const relative = process.env.AGENT_CHECK_SCRIPT ?? DEFAULT_SCRIPT;
  const script = join(cwd, relative);
  return existsSync(script) ? script : undefined;
}

export type CheckOutcome = { ok: boolean; output: string; code: number | null; timedOut: boolean };

const run = promisify(execFile);

/** Runs the script with bash; never throws — a timeout or crash is an outcome, not a hook error. */
export async function runCheck(script: string, cwd: string, timeoutMs = TIMEOUT_MS): Promise<CheckOutcome> {
  try {
    const { stdout, stderr } = await run("bash", [script], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: process.env,
    });
    return { ok: true, output: `${stdout}${stderr}`, code: 0, timedOut: false };
  } catch (error) {
    const failure = error as {
      code?: number | string | null;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
      message?: string;
    };
    const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim() || failure.message || String(error);
    const timedOut = failure.killed === true || failure.signal === "SIGTERM";
    const code = typeof failure.code === "number" ? failure.code : null;
    return { ok: false, output, code, timedOut };
  }
}

/** The continuation message handed back to the model after a failed check. */
export function checkFeedback(attempt: number, maxAttempts: number, outcome: CheckOutcome): string {
  const why = outcome.timedOut ? "超时" : `退出码 ${outcome.code ?? "?"}`;
  const tail = outcome.output.trim().slice(-MAX_OUTPUT_CHARS);
  return [
    `scripts/check.sh 没通过（第 ${attempt}/${maxAttempts} 次，${why}）。先修失败，再验证一次，修完之前别说做完了。`,
    tail.length > 0 ? tail : "(没有输出)",
  ].join("\n");
}

type CheckInput = { conversationId: number; cwd: string; script: string; attempt: number };

const CheckTask = defineTask<CheckInput, { phase: "run" }, YieldDecision>({
  name: "app.check-guard",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (task: RunningTask<CheckInput, { phase: "run" }, YieldDecision>, runtime, context: Context) => {
      const done = async (result: YieldDecision) => {
        await settle("app.check-guard", () =>
          runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context),
        );
      };
      const outcome = await runCheck(task.input.script, task.input.cwd);
      if (outcome.ok) {
        log("check-guard", "check passed", { conversationId: task.input.conversationId, attempt: task.input.attempt });
        return done({});
      }
      if (task.input.attempt >= MAX_ATTEMPTS) {
        log("check-guard", "check still failing, allowing the answer through", {
          conversationId: task.input.conversationId,
          attempt: task.input.attempt,
        });
        return done({});
      }
      log("check-guard", "check failed, continuing the run", {
        conversationId: task.input.conversationId,
        attempt: task.input.attempt,
        code: outcome.code,
        timedOut: outcome.timedOut,
      });
      return done({ continue: checkFeedback(task.input.attempt, MAX_ATTEMPTS, outcome) });
    },
  },
  abort: (_task, runtime, context) =>
    settle("app.check-guard", () =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    ),
});

/** The Stop-hook gate. Exported so a test can drive it with a narrow cwd resolver. */
export async function checkOnYield(
  api: Pick<HookApi, "conversationId">,
  getCwd?: (conversationId: number) => Promise<string | undefined>,
): Promise<{ kind: "tasks"; tasks: readonly HookTask[] } | undefined> {
  if (process.env.AGENT_CHECK_HOOK === "0") return undefined;
  const conversationId = idNumber(api.conversationId);
  if (!edits.has(conversationId)) return undefined;
  if (getCwd === undefined) return undefined;
  const cwd = await getCwd(conversationId).catch((error: unknown) => {
    logError("check-guard", "read conversation cwd failed", error);
    return undefined;
  });
  if (cwd === undefined || cwd.length === 0) return undefined;
  const script = checkScriptIn(cwd);
  if (script === undefined) return undefined;
  const attempt = (attempts.get(conversationId) ?? 0) + 1;
  if (attempt > MAX_ATTEMPTS) return undefined;
  attempts.set(conversationId, attempt);
  return {
    kind: "tasks" as const,
    tasks: [hookTask(CheckTask, { conversationId, cwd, script, attempt })],
  };
}

export function createCheckGuardExtension(host: Pick<ExtensionHost, "getRuntime">) {
  return defineExtension({
    name: "check-guard",
    tasks: [CheckTask],
    hooks: [
      hook(ToolTask, {
        afterTool: (call, _result, api) => {
          if (call.name === "write" || call.name === "edit") edits.add(idNumber(api.conversationId));
          return undefined;
        },
      }),
      hook(GenerationTask, {
        onYield: (_answer, api) =>
          checkOnYield(api, async (conversationId) => {
            const runtime = host.getRuntime();
            return runtime === undefined ? undefined : await runtime.cwdOf(conversationId);
          }),
      }),
    ],
  });
}

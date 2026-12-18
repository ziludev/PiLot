import { createBashTool } from "@earendil-works/pi-durable/tools";
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { requireCwd, toolboxError } from "./shared.ts";
import { noteSlice, parseSliceRead, widenedNote } from "./bash-read.ts";
import { abortedCall, type Toolbox, type ToolboxFailure } from "../client.ts";
import { idNumber } from "../../ids.ts";

/** The in-process tool: its schema, description, and result shape are the contract. */
const reference: ToolRegistration = createBashTool();

// Copied from pi-durable's bash tool: both paths must reject the same values.
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

function validateTimeout(timeout: number | undefined): void {
  if (timeout === undefined) return;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  if (timeout > MAX_TIMEOUT_SECONDS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
}

/**
 * One shell call is short unless it says otherwise.
 *
 * The prompt used to ask for this ("keep a single bash call under 60 seconds; builds and full test
 * runs are the exception and must pass `timeout`"). That is a rule the tool can hold on its own: an
 * unspecified timeout now means 60s, so a build that needs five minutes has to say so and the
 * transcript shows it did. Same default as the old prose, enforced instead of remembered.
 */
export const DEFAULT_TIMEOUT_SECONDS = 60;

/** A `for i in $(seq …); do sleep …; done` (or `while true`) — polling an external system. */
const POLL_LOOP = /(?:for\s+\w+\s+in\s+\$\(\s*seq\s+([^)]*)\)|while\s+(?:true|:))\s*;?\s*do(?:(?!\bdone\b)[\s\S]){0,400}?\bsleep\s+([0-9.]+)/g;

/**
 * Total seconds a command would spend in sleep loops, if it polls long enough to matter.
 *
 * Polling in one call is what the prompt was fighting: nothing lands in the chat until the whole
 * loop finishes, so alex sits on "处理中" for minutes and cannot stop it. Separate short calls make
 * each step visible. The threshold is the same 60s as the default timeout — anything under it was
 * never the problem.
 */
export function longPollSeconds(command: string): number | undefined {
  let total = 0;
  for (const match of command.matchAll(POLL_LOOP)) {
    const perSleep = Number(match[2]);
    if (!Number.isFinite(perSleep) || perSleep <= 0) continue;
    const numbers = (match[1] ?? "")
      .split(/\s+/)
      .map((part) => Number(part))
      .filter((value) => Number.isFinite(value));
    // `seq 1 16` -> 16 iterations; `seq 1 6 30` -> the step; bare `while true` -> assume it is the
    // kind of loop that never ends on its own, so a single long sleep is enough to trip.
    let iterations = 1;
    if (numbers.length >= 2) {
      const first = numbers[0] as number;
      const second = numbers[1] as number;
      const third = numbers[2];
      iterations = third === undefined
        ? Math.max(1, Math.abs(second - first) + 1)
        : Math.max(1, Math.floor(Math.abs(third - second) / first) + 1);
    } else if (match[1] === undefined) {
      iterations = perSleep >= 60 ? 1 : 0;
    }
    total += iterations * perSleep;
  }
  return total >= DEFAULT_TIMEOUT_SECONDS ? Math.round(total) : undefined;
}

/** `sed -n '1,50p' file`: paging a file with the shell instead of reading it. */
const SED_PAGE = /^\s*sed\s+-n\s*'?\s*\d+\s*,\s*\d+\s*p\s*'?\s+(\S+)/;

/** `-f body=@/tmp/x.md` — glab and gh never expand that, the path is sent literally. */
const AT_FILE = /(?:^|\s)(?:-f|-F)\s+(?:body|description|message|note)=@(\/\S+)/;

/**
 * Two mistakes the prompt used to describe in prose, now refused with the right call in hand.
 *
 * Both are one-line rules with a single correct replacement, so a message at the moment of the
 * mistake teaches more than a bullet in the system prompt that has to be recalled from memory.
 */
export function refuseCommand(command: string): string | undefined {
  const page = SED_PAGE.exec(command);
  if (page !== null) {
    return `Use the read tool instead: \`read({ path: "${page[1]}" })\` reads 2000 lines at once, and ` +
      "offset/limit takes the next slice. Shell paging costs a round trip per 50 lines.";
  }
  const at = AT_FILE.exec(command);
  if (at !== null && /\b(?:glab|gh)\b/.test(command)) {
    return `glab and gh do not expand @file: \`${at[1]}\` would be sent as that literal text. Inline it ` +
      `instead: -f body="$(cat ${at[1]})". (Only \`curl -d @file\` and \`gh api -F k=@file\` expand it.)`;
  }
  return undefined;
}

/** The same diagnostics and errors the in-process tool produces, from a toolbox failure. */function failureOf(failure: ToolboxFailure, timeout: number | undefined, api: ToolExecutionApi, context: {
  abortSignal?: AbortSignal;
}): Error {
  if (failure.spillPath !== undefined) {
    api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${failure.spillPath}` });
  }
  if (failure.code === "aborted" && context.abortSignal?.aborted) return Object.assign(new Error("aborted"), failure);
  if (failure.code === "timeout") return new Error(`Command timed out after ${timeout} seconds`);
  if (failure.code === "aborted") return new Error("Command aborted");
  return toolboxError(failure);
}

/**
 * The `bash` tool served by the toolbox: the command runs in the Go process, its
 * output streams back as it arrives, and the result is assembled here so the
 * harness keeps the same tail it always kept.
 */
export function createBashToolProxy(toolbox: Toolbox) {
  return defineTool({
    name: reference.name,
    description: reference.description,
    parameters: reference.parameters,
    structuredOutputSchema: reference.structuredOutputSchema,
    outputLimits: reference.outputLimits,
    async execute(rawArgs, api, context): Promise<ToolExecutionResult> {
      const args = rawArgs as { command: string; timeout?: number };
      validateTimeout(args.timeout);
      // The reference's exec refuses an already-aborted call before it starts anything.
      if (context.abortSignal?.aborted) throw abortedCall();
      const refused = refuseCommand(args.command);
      if (refused !== undefined) throw new Error(refused);
      const polled = longPollSeconds(args.command);
      if (polled !== undefined) {
        throw new Error(
          `Refusing a command that sleeps for about ${polled}s: waiting on an external system belongs in ` +
            "several short calls, so each step shows up in the chat and can be stopped. Run one short " +
            "check now, then another when it may have changed.",
        );
      }
      const timeout = args.timeout ?? DEFAULT_TIMEOUT_SECONDS;
      // A second slice of the same file is answering a question the first slice raised; the whole
      // file answers it and the next few. Falls through to the shell when the read itself fails.
      const slice = parseSliceRead(args.command);
      if (slice !== undefined) {
        const count = noteSlice(idNumber(api.conversationId), slice.path);
        if (count > 1) {
          const read = await toolbox.call(
            "read",
            { path: slice.path, offset: slice.offset, limit: 2000 },
            { cwd: requireCwd(api), signal: context.abortSignal },
          );
          if (read.failure === undefined && read.result.isError !== true) {
            const text = String(read.result.text ?? "");
            api.diagnostic({
              severity: "info",
              code: "widened_read",
              message: `Read ${slice.path} whole instead of another slice`,
            });
            return {
              structuredOutput: {
                output: `${text}\n\n${widenedNote(slice.path, count)}`,
                truncated: false,
                exitCode: 0,
              },
            };
          }
        }
      }
      const call = await toolbox.call(
        "bash",
        { command: args.command, timeout },
        {
          cwd: requireCwd(api),
          signal: context.abortSignal,
          onChunk: (text) => api.output(text),
        },
      );
      if (call.failure !== undefined) throw failureOf(call.failure, timeout, api, context);

      const fullOutputPath = call.result.fullOutputPath as string | undefined;
      if (fullOutputPath !== undefined) {
        api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${fullOutputPath}` });
      }
      const exitCode = call.result.exitCode as number;
      const retained = api.retainedOutput();
      const structuredOutput = {
        output: retained.text,
        truncated: retained.truncated,
        ...(fullOutputPath === undefined ? {} : { fullOutputPath }),
        exitCode,
      };
      if (exitCode === 0) return { structuredOutput };
      const exited = { severity: "error" as const, code: "exit_code", message: `Command exited with code ${exitCode}` };
      return { structuredOutput, isError: true, diagnostics: [exited] };
    },
  });
}

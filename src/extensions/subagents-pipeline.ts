import type { Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { answerTextInTx } from "../core/answer.ts";
import { config } from "../config.ts";
import { idNumber, toConversationId, toEntryId, toOptionalEntryId } from "../ids.ts";
import { log, logError } from "../log.ts";
import { collectSnapshot, gateStage, type GateResult, type GateStage } from "../runtime/gate.ts";
import { ContractDoc, contractHashes, contractNotice, parseContractPaths, type ContractHashes } from "./contract.ts";
import { ROLES, type RoleName } from "./roles.ts";

/** How many times a stage is asked for the rest of its work before the pipeline gives up on it. */
const STAGE_ROUNDS = 3;

// 失败也带着子会话号：一轮没答出来的孩子，它的会话恰恰是最该被翻的。
export type SubagentResult =
  | { ok: true; text: string; conversationId: number; gate?: GateResult }
  | { ok: false; error: string; conversationId?: number };

export type StageSettled = {
  status: string;
  reason?: string;
  answer?: unknown;
  entry?: unknown;
  detail?: unknown;
};

export type StageChild = {
  submit(
    input: { type: "input"; content: string; requestId: string } | { type: "continue"; requestId: string },
    context: Context,
  ): Promise<{ wait(context: Context): Promise<StageSettled> }>;
};

export type StageKey = GateStage;

export type FeatureStage = { key: StageKey; role: RoleName; title: string; step: string };

export type StageOps = {
  context: Context;
  logTag: string;
  ensureChild(key: string, role: RoleName): Promise<number>;
  child(id: number): Promise<StageChild | undefined>;
  stageCwd?(conversationId: number): Promise<string>;
  memo(key: string): Promise<unknown>;
  remember(key: string, value: unknown): Promise<void>;
  commit(fn: (tx: Tx) => void | Promise<void>): Promise<void>;
  requestId(key: string, suffix?: string): string;
  output(text: string): void;
  stageStart?(stage: FeatureStage): void;
};

export type FeatureStageResult = {
  stage: FeatureStage;
  ok: boolean;
  text?: string;
  error?: string;
  gate?: GateResult;
  memoized?: boolean;
};

export type FeaturePipelineResult = {
  outputs: Record<string, string>;
  gates: Record<string, GateResult>;
  results: FeatureStageResult[];
  failedAt?: StageKey;
  failedError?: string;
};

export type FeaturePipelineHost = StageOps & {
  spec: string;
  stages: FeatureStage[];
  continueOnFailure?: (key: StageKey) => boolean;
};

/** One stage order for both background and synchronous feature runs. */
export function featureStages(skipTests: boolean, skipReview: boolean): FeatureStage[] {
  const stages: FeatureStage[] = [
    { key: "feature-design", role: "designer", title: "写设计文档", step: "①" },
    { key: "feature-implement", role: "implementer", title: "实现", step: "②" },
  ];
  if (!skipTests) stages.push({ key: "feature-test", role: "tester", title: "写测试", step: "③" });
  if (!skipReview) stages.push({ key: "feature-review", role: "reviewer", title: "评审改动", step: "④" });
  return stages;
}

export async function executeChildStage(
  ops: StageOps,
  params: { key: string; role: RoleName; task: string; gate?: GateStage; frozenPaths?: string[] },
): Promise<SubagentResult> {
  const frozenPaths = params.frozenPaths ?? [];
  let spawned: number | undefined;
  try {
    const conversationId = await ops.ensureChild(params.key, params.role);
    spawned = conversationId;
    const child = await ops.child(conversationId);
    if (child === undefined) {
      return { ok: false, error: `子会话 ${conversationId} 丢失`, conversationId };
    }
    const stageCwd =
      params.gate === undefined
        ? undefined
        : ops.stageCwd === undefined
          ? config.workspace
          : await ops.stageCwd(conversationId);
    const beforeKey = `stage-before:${params.key}`;
    let before: Awaited<ReturnType<typeof collectSnapshot>> | undefined;
    if (stageCwd !== undefined) {
      before = (await ops.memo(beforeKey)) as Awaited<ReturnType<typeof collectSnapshot>> | undefined;
      if (before === undefined) {
        before = await collectSnapshot(stageCwd);
        await ops.remember(beforeKey, before);
      }
    }
    if (frozenPaths.length > 0) {
      await ops.commit(async (tx) => {
        const doc = await tx.doc(ContractDoc, toConversationId(conversationId));
        doc.paths = frozenPaths;
      });
    }
    let contractBase: ContractHashes | undefined;
    if (stageCwd !== undefined && frozenPaths.length > 0) {
      const contractKey = `contract-base:${params.key}`;
      contractBase = (await ops.memo(contractKey)) as ContractHashes | undefined;
      if (contractBase === undefined) {
        contractBase = await contractHashes(stageCwd, frozenPaths);
        await ops.remember(contractKey, contractBase);
      }
    }
    const startedAt = Date.now();
    ops.output(`→ ${params.role}（${ROLES[params.role].title}）开始…\n`);
    const submission = await child.submit(
      { type: "input", content: params.task, requestId: ops.requestId(params.key) },
      ops.context,
    );
    let settled = await submission.wait(ops.context);
    for (
      let round = 1;
      round <= STAGE_ROUNDS && settled.status === "unanswered" && settled.reason === "turn_limit";
      round += 1
    ) {
      log(ops.logTag, `${params.role} hit the step limit, continuing`, { key: params.key, round });
      const more = await child.submit(
        { type: "continue", requestId: ops.requestId(params.key, `:c${round}`) },
        ops.context,
      );
      settled = await more.wait(ops.context);
    }
    if (settled.status !== "done" || settled.answer === undefined) {
      if (settled.reason === "turn_limit") {
        return {
          ok: false,
          error: `${params.role} 用完 ${(STAGE_ROUNDS + 1) * ROLES[params.role].maxTurns} 步还没收尾，改动多半已经落盘，去会话 ${conversationId} 看`,
          conversationId,
        };
      }
      return {
        ok: false,
        error: `${params.role} 没答出来：${settled.reason ?? "unanswered"}${settled.detail === undefined ? "" : `（${String(settled.detail)}）`}`,
        conversationId,
      };
    }
    let text = "";
    await ops.commit(async (tx) => {
      text = await answerTextInTx(tx, toConversationId(conversationId), toEntryId(idNumber(settled.answer)), toOptionalEntryId(settled.entry));
    });
    if (text.length === 0) return { ok: false, error: `${params.role} 产出为空`, conversationId };
    let gateResult: GateResult | undefined;
    if (params.gate !== undefined && stageCwd !== undefined && before !== undefined) {
      const gated = await gateStage({
        stage: params.gate,
        cwd: stageCwd,
        before,
        text,
        frozen: contractBase === undefined ? undefined : { cwd: stageCwd, paths: frozenPaths, baseline: contractBase },
        ask: async (message) => {
          const again = await child.submit(
            { type: "input", content: message, requestId: ops.requestId(params.key, ":gate") },
            ops.context,
          );
          const settledAgain = await again.wait(ops.context);
          if (settledAgain.status !== "done" || settledAgain.answer === undefined) return undefined;
          let more = "";
          await ops.commit(async (tx) => {
            more = await answerTextInTx(tx, toConversationId(conversationId), toEntryId(idNumber(settledAgain.answer)), toOptionalEntryId(settledAgain.entry));
          });
          return more;
        },
      });
      text = gated.text;
      gateResult = gated.result;
      gateResult.ms = Date.now() - startedAt;
      ops.output(
        `${gateResult.ok ? "✔" : "❌"} ${params.gate.replace("feature-", "")} 脚本核验${gateResult.ok ? "通过" : "未通过"}\n`,
      );
      if (!gateResult.ok) {
        log(ops.logTag, `${params.role} failed the gate`, { key: params.key, lines: gateResult.lines });
        return {
          ok: false,
          error: `${params.role} 没过脚本核验：\n${gateResult.lines.join("\n")}`,
          conversationId,
        };
      }
    }
    log(ops.logTag, `${params.role} answered`, { key: params.key, chars: text.length });
    ops.output(`✔ ${params.role} 完成（${text.length} 字）\n`);
    return { ok: true, text, conversationId, gate: gateResult };
  } catch (error) {
    logError(ops.logTag, `${params.role} failed`, error);
    return { ok: false, error: `${params.role}: ${(error as Error).message}`, conversationId: spawned };
  }
}

export async function runFeaturePipeline(host: FeaturePipelineHost): Promise<FeaturePipelineResult> {
  const outputs: Record<string, string> = {};
  const gates: Record<string, GateResult> = {};
  const results: FeatureStageResult[] = [];
  for (const stage of host.stages) {
    const done = (await host.memo(`stage:${stage.key}`)) as string | undefined;
    if (done !== undefined) {
      outputs[stage.key] = done;
      const remembered = (await host.memo(`gate:${stage.key}`)) as GateResult | undefined;
      if (remembered !== undefined) gates[stage.key] = remembered;
      results.push({ stage, ok: true, text: done, gate: remembered, memoized: true });
      continue;
    }
    const scope = stage.key === "feature-review" ? (gates["feature-implement"]?.touched ?? []) : [];
    const frozenPaths =
      stage.key === "feature-implement" || stage.key === "feature-test"
        ? parseContractPaths(outputs["feature-design"] ?? "")
        : [];
    const prompt = buildStagePrompt(stage.key, host.spec, outputs, scope, frozenPaths);
    host.stageStart?.(stage);
    const result = await executeChildStage(host, {
      key: stage.key,
      role: stage.role,
      task: prompt,
      gate: stage.key,
      frozenPaths,
    });
    if (!result.ok) {
      results.push({ stage, ok: false, error: result.error });
      if (host.continueOnFailure?.(stage.key) === true) continue;
      return { outputs, gates, results, failedAt: stage.key, failedError: result.error };
    }
    outputs[stage.key] = result.text;
    if (result.gate !== undefined) {
      gates[stage.key] = result.gate;
      await host.remember(`gate:${stage.key}`, result.gate);
    }
    await host.remember(`stage:${stage.key}`, result.text);
    results.push({ stage, ok: true, text: result.text, gate: result.gate });
  }
  return { outputs, gates, results };
}

export function buildStagePrompt(
  key: StageKey,
  spec: string,
  previous: Record<string, string>,
  /** Files the implement stage changed, from the gate — the review's only trusted scope. */
  changed: string[] = [],
  /** Files the design froze: downstream stages build against them, not through them. */
  frozen: string[] = [],
): string {
  const design = previous["feature-design"] ?? "";
  const implementation = previous["feature-implement"] ?? "";
  const contract = contractNotice(frozen);
  if (key === "feature-design") {
    return `需求：\n${spec}\n\n请写设计文档并保存到 workspace/docs/ 下，给出路径、摘要和给实现者的注意事项。\n\n文档里必须有一节 \`## 契约文件\`：把后续实现和测试都不许改的共享边界一行一个列出来（接口/类型/schema/proto/公共常量表/被多个模块引用的函数签名）。这一节是硬约束——写进去的文件在实现阶段会被工具直接拒绝修改，所以只列真正共享的，不要把实现细节塞进来；没有就写「无」。`;
  }
  if (key === "feature-implement") {
    return `需求：\n${spec}\n\n设计文档与注意事项：\n${design}\n\n${contract === "" ? "" : `${contract}\n\n`}请实现并自测，然后按约定格式汇报。`;
  }
  if (key === "feature-review") {
    const scope = changed.length === 0 ? "（脚本没取到清单：自己用 git status / git diff 找）" : changed.map((path) => `- ${path}`).join("\n");
    return `需求：\n${spec}\n\n设计摘要：\n${design}\n\n本次改动文件（脚本从 git 取的范围）：\n${scope}\n\n实现者和测试者的自述故意不给你——那会带偏你看到的东西。自己读 git diff 和这些文件，然后：\n- 每条问题必须带 文件:行 和理由；查不到的单独列 UNKNOWN。\n- 只列真正必须改的，最多三条；没有就一句话说通过。`;
  }
  return `需求：\n${spec}\n\n设计摘要：\n${design}\n\n实现者的汇报：\n${implementation}\n\n${contract === "" ? "" : `${contract}\n\n`}请按约定写测试并运行一次。`;
}

/** Cut a report at a line, not mid-word: a headline that ends in "…（还有 1 千字）" reads as shorthand. */
export function cutAtLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const boundary = cut.lastIndexOf("\n");
  const kept = boundary > max * 0.6 ? cut.slice(0, boundary) : cut;
  const left = text.length - kept.length;
  return `${kept}\n…（还有约 ${Math.round(left / 100) * 100} 字，完整版在客户端这一轮里）`;
}

/** The design's "需要拍板" section, lifted to the top of the report: a decision buried on page 4 is a decision nobody makes. */
export function decisionsFrom(design: string): string {
  const lines = design.split("\n");
  const start = lines.findIndex((line) => line.includes("需要拍板"));
  if (start === -1) return "";
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (line.includes("需要拍板")) continue;
    body.push(line);
  }
  const text = body.join("\n").trim();
  return /^(无|没有|none)\.?$/i.test(text) ? "" : text;
}

export function buildSummary(
  spec: string,
  outputs: Record<string, string>,
  stages: ReadonlyArray<{ key: string }>,
  gates: Record<string, GateResult>,
): string {
  const body = stages
    .map((stage) => {
      const text = outputs[stage.key] ?? "";
      return `**${stage.key.replace("feature-", "")}**\n${text.slice(0, 900)}`;
    })
    .join("\n\n");
  // Say which parts a script checked and which are only the stage's own claim: a report that reads
  // the same whether or not the work was verified is how "做完了" stopped meaning anything.
  const checked = stages.filter((stage) => gates[stage.key] !== undefined);
  const soft = checked.flatMap((stage) => gates[stage.key]!.checks.filter((check) => !check.ok));
  const block =
    checked.length === 0
      ? ""
      : `**机器核验（脚本判定）**\n${checked
          .map((stage) => {
            const gate = gates[stage.key]!;
            const name = stage.key.replace("feature-", "");
            const flags = gate.checks.map((check) => `${check.ok ? "✅" : "⚠️"}${check.name}`).join(" " );
            const seconds = gate.ms === undefined ? "" : `（${Math.round(gate.ms / 1000)}s）`;
            return `- ${name} ${gate.ok ? "✅" : "❌"} ${flags}${seconds}`;
          })
          .join("\n")}\n其余结论来自各角色自述，未经脚本核验${soft.length === 0 ? "" : `；另有 ${soft.length} 项只有自述`}。\n\n`;
  const decisions = decisionsFrom(outputs["feature-design"] ?? "");
  const ask = decisions.length === 0 ? "" : `**要你拍板**\n${decisions}\n\n`;
  return `需求：${spec.slice(0, 200)}\n\n${ask}${block}${body}`;
}

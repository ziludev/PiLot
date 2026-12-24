import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { defineDoc, defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { config } from "../config.ts";

/**
 * 契约先行：设计阶段把「下游不许改」的共享文件写下来，实现 / 测试阶段在工具层直接被挡住。
 *
 * 多角色并行改同一个仓库时，九成的集成冲突不在业务代码，而在大家各改各的接口、类型、schema。
 * 提示词里写「请不要改」只能降低概率；这里把清单存进子会话的文档，`write`/`edit` 进来先查，
 * 命中就当场拒绝并告诉它该怎么改——软约束变硬约束。
 *
 * 清单来自设计文档里的 `## 契约文件` 一节（一行一个路径）。没有这一节就等于没有契约，
 * 老流程照跑，不会因为没写就失败。
 */

export type ContractHashes = Record<string, string | null>;

/** One child conversation's frozen files, as design wrote them (repo-relative). */
export const ContractDoc = defineDoc<{ paths: string[] }>({
  kind: "app.contract",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ paths: [] }),
  checkpointWhen: () => false,
});

const HEADING = /^#{1,6}\s/;
/** `契约文件` 这一节，允许前后带修饰词：`## 冻结的契约文件`、`### 契约文件（不要改）`。 */
const CONTRACT_HEADING = /^#{1,6}\s*[^\n]*契约/;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;
const NONE = /^(无|没有|none|n\/a|—|-)$/i;

/**
 * A path a downstream stage may be blocked on: no absolute paths, no `..`, no globs, no prose.
 * Anything else is a line the design wrote for a reader, not a file we can freeze.
 */
function asContractPath(raw: string): string | undefined {
  // `- \`src/api/user.ts\` —— 用户接口` → `src/api/user.ts`
  const first = raw.replace(/`/g, "").trim().split(/[\s(（,，、;；:：—]/)[0] ?? "";
  if (first.length === 0 || NONE.test(first)) return undefined;
  if (first.startsWith("/") || first.includes("..") || /[*?[\]{}]/.test(first)) return undefined;
  if (!/[/.]/.test(first)) return undefined;
  return first.replace(/^\.\//, "").replace(/[.,;:]+$/, "");
}

/** The design's `## 契约文件` section, as paths. Empty when the design has no such section. */
export function parseContractPaths(text: string): string[] {
  const lines = text.split("\n");
  const found: string[] = [];
  let inSection = false;
  for (const line of lines) {
    if (HEADING.test(line)) {
      inSection = CONTRACT_HEADING.test(line);
      continue;
    }
    if (!inSection) continue;
    const bullet = BULLET.exec(line);
    if (bullet === null) continue;
    const path = asContractPath(bullet[1]!);
    if (path !== undefined) found.push(path);
  }
  // A design that wrote it as one line (`契约文件：a.ts、b.ts`) is still a contract.
  if (found.length === 0) {
    for (const line of lines) {
      const inline = /契约文件\s*[:：]\s*(.+)$/.exec(line);
      if (inline === null) continue;
      for (const piece of inline[1]!.split(/[、,，;；\s]+/)) {
        const path = asContractPath(piece);
        if (path !== undefined) found.push(path);
      }
    }
  }
  return [...new Set(found)];
}

/** What each frozen file looks like right now; `null` = the design named a file that is not there. */
export async function contractHashes(cwd: string, paths: readonly string[]): Promise<ContractHashes> {
  const out: ContractHashes = {};
  for (const path of paths) {
    const file = isAbsolute(path) ? path : join(cwd, path);
    try {
      out[path] = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);
    } catch {
      out[path] = null;
    }
  }
  return out;
}

/** Files whose content moved since the baseline — edits, deletions and late additions alike. */
export function changedContracts(before: ContractHashes, after: ContractHashes): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => (before[key] ?? null) !== (after[key] ?? null)).sort();
}

/**
 * Which frozen file a write is aimed at, if any. Compared as absolute paths, with a suffix match
 * as the fallback: a child whose cwd sits below the repo root still names the same file.
 */
export function contractHit(paths: readonly string[], target: string, cwd: string): string | undefined {
  if (target.length === 0) return undefined;
  const abs = normalize(isAbsolute(target) ? target : resolve(cwd, target));
  for (const path of paths) {
    const frozen = normalize(isAbsolute(path) ? path : resolve(cwd, path));
    if (abs === frozen) return path;
    if (!isAbsolute(path) && abs.endsWith(`/${path}`)) return path;
  }
  return undefined;
}

/** What a downstream stage is told about the contract, before it starts working. */
export function contractNotice(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  return [
    "已冻结的契约文件（设计阶段定下的共享边界，本阶段不许修改）：",
    ...paths.map((path) => `- ${path}`),
    "需要改契约时不要自己动手：在汇报里写清「要改哪个文件、为什么、新的签名/结构」，由设计阶段改。",
  ].join("\n");
}

/**
 * The hard edge. Registered for every conversation; it does nothing until a design freezes a list
 * into that child's own doc, so an ordinary chat never notices it.
 */
export const contractExtension = defineExtension({
  name: "contract",
  hooks: [
    hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (call.name !== "write" && call.name !== "edit") return undefined;
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const target = typeof args["path"] === "string" ? args["path"] : "";
        if (target.length === 0) return undefined;
        const doc = await api
          .snapshot(ContractDoc, api.conversationId, context)
          .catch(() => undefined);
        const paths = doc?.paths ?? [];
        if (paths.length === 0) return undefined;
        const hit = contractHit(paths, target, config.workspace);
        if (hit === undefined) return undefined;
        console.log(`[contract] refused write to frozen file: ${target}`);
        return {
          block:
            `${hit} 是设计阶段冻结的契约文件，这个阶段不能改它。` +
            "改实现去适配契约；确实要改契约，就把「改哪个文件、为什么、新的签名」写进汇报，交给设计阶段改。",
        };
      },
    }),
  ],
});

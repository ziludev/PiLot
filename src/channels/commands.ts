import type { Context } from "@earendil-works/chord/context";
import type { Harness, Conversation } from "@earendil-works/pi-durable";
import type { AgentRuntime } from "../runtime-types.ts";
import type { ChannelKind } from "../core/surface-id.ts";
import { chatAccess, levelOf, proactiveOf, setChatLevel, setChatTopic, setProactive, type ProactiveMode } from "../core/access.ts";
import { collectDigest } from "../extensions/digest.ts";
import { collectKetchup, formatKetchup } from "../core/ketchup.ts";
import { addChatNote, chatNotes, clearChatNotes, removeChatNote, renderNotes } from "../extensions/memory.ts";
import { cancelQueuedTurns } from "../core/turn-queue.ts";
import { resolveApprovalAction, type ApprovalAction } from "./approvals.ts";

export const SHARED_COMMAND_NAMES = [
  "help",
  "approve",
  "deny",
  "allow",
  "close",
  "open",
  "stop",
  "new",
  "compact",
  "steer",
  "cost",
  "memory",
  "memo",
  "model",
  "project",
  "id",
  "ketchup",
  "digest",
  "proactive",
] as const;

export const CHANNEL_HELP = [
  "**命令**",
  "- `/help` 命令一览",
  "- `/approve <id> [session|all]`、`/deny <id>` 处理待审批",
  "- `/allow`、`/close` 打开/关闭本会话；`/open [主题]` 带主题放行",
  "- `/new [交接]` 换新上下文；`/compact` 压缩上下文",
  "- `/stop` 中断当前任务；`/steer 内容` 插话",
  "- `/cost` 今日花费；`/memory` 看记忆；`/memo [add|del|clear]` 本会话记忆",
  "- `/model [id|default id|thinking 级别]` 查看/切换模型",
  "- `/project [名字]` 查看/切换仓库",
  "- `/id` 当前 surface / conversation / 模型",
  "- `/ketchup`、`/digest` 回顾与早报（owner）",
  "- `/proactive off|observe|auto` 主动消息模式（owner）",
].join("\n");

export const GROUP_MEMBER_INSTRUCTIONS =
  "你是群里的助手，这条消息来自群成员（不是 owner）。可以查资料、读文件、回答问题；" +
  "不能改文件、不能执行写操作、不能读取密钥。需要写操作时告诉对方这一步只有 owner 能做。";

export type SharedCommandInput = {
  runtime: AgentRuntime;
  harness: Harness;
  context: Context;
  channelKind: ChannelKind;
  surfaceId: string;
  senderId: string;
  isOwner: boolean;
  ownerName?: string;
  conversationId: number;
  conversation: Conversation;
  chatType?: "p2p" | "group";
  text: string;
};

export type SharedCommandOutcome = { handled: boolean; reply?: string; command?: string };

const OWNER_ONLY = new Set([
  "approve",
  "deny",
  "allow",
  "close",
  "open",
  "model",
  "ketchup",
  "digest",
  "proactive",
  "compact",
]);

function parseCommand(text: string): { name: string; args: string } | undefined {
  const command = text.trim().replace(/^(?:(?:<@!?[^>]+>|@\S*)\s*)+/, "");
  const match = /^\/([^\s@]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(command);
  if (match === null) return undefined;
  return { name: (match[1] ?? "").toLowerCase(), args: (match[2] ?? "").trim() };
}

function normalizeName(name: string): string {
  if (name === "帮助" || name === "h") return "help";
  if (name === "重置" || name === "新会话" || name === "清空" || name === "reset") return "new";
  if (name === "压缩") return "compact";
  if (name === "停止" || name === "中断" || name === "abort") return "stop";
  if (name === "插话") return "steer";
  if (name === "进度" || name === "怎么样了") return "ketchup";
  if (name === "早报" || name === "昨晚") return "digest";
  if (name === "模型") return "model";
  if (name === "approve" || name === "允许") return "approve";
  if (name === "deny" || name === "拒绝") return "deny";
  return name;
}

const OWNER_ACCESS_COMMANDS = new Set(["allow", "open", "close", "approve", "deny"]);

/** True for commands an owner may use to open or approve a surface before it is opened. */
export function isOwnerAccessCommand(text: string): boolean {
  const parsed = parseCommand(text);
  return parsed !== undefined && OWNER_ACCESS_COMMANDS.has(normalizeName(parsed.name));
}

/** True for owner-only shared commands that still make sense in a group when mentions are required. */
export function isOwnerCommand(text: string): boolean {
  const parsed = parseCommand(text);
  return parsed !== undefined && OWNER_ONLY.has(normalizeName(parsed.name));
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handleSharedCommand(input: SharedCommandInput): Promise<SharedCommandOutcome> {
  const parsed = parseCommand(input.text);
  if (parsed === undefined) return { handled: false };
  const name = normalizeName(parsed.name);
  if (!SHARED_COMMAND_NAMES.includes(name as (typeof SHARED_COMMAND_NAMES)[number]) && name !== "model") {
    return { handled: false };
  }
  const ownerName = input.ownerName ?? "owner";
  if (OWNER_ONLY.has(name) && !input.isOwner) {
    return { handled: true, command: name, reply: `只有 ${ownerName} 能使用 /${name}。` };
  }
  const { args } = parsed;
  const { runtime, conversation, conversationId, harness, context } = input;

  if (name === "help") return { handled: true, command: name, reply: CHANNEL_HELP };

  if (name === "approve" || name === "deny") {
    const [query = "", mode = ""] = args.split(/\s+/);
    if (query.length === 0) return { handled: true, command: name, reply: `用法：/${name} <审批短ID>${name === "approve" ? " [session|all]" : ""}` };
    const action: ApprovalAction = name === "deny" ? "deny" : mode === "all" ? "all" : mode === "session" ? "session" : "approve";
    const outcome = await resolveApprovalAction({ action, query, by: `${input.channelKind}:${input.senderId}`, runtime: { grantSession: runtime.grantSession } });
    if (!outcome.ok) return { handled: true, command: name, reply: `没有找到待审批：${outcome.error}` };
    const grantNote = outcome.granted.length > 0 ? `（本会话已授权：${outcome.granted.join(", ")}）` : "";
    return { handled: true, command: name, reply: action === "deny" ? `❌ 已拒绝 ${outcome.callId.slice(-8)}` : `✅ 已允许 ${outcome.callId.slice(-8)}${grantNote}` };
  }

  if (name === "allow" || name === "close" || name === "open") {
    if (name === "close") {
      await setChatLevel(harness, context, input.surfaceId, "closed");
      return { handled: true, command: name, reply: "已关闭本会话：不再响应新消息。" };
    }
    const level = input.chatType === "group" ? "group" : "owner";
    await setChatLevel(harness, context, input.surfaceId, level);
    if (name === "open") await setChatTopic(harness, context, conversationId, args.length > 0 ? args : undefined);
    return { handled: true, command: name, reply: name === "open" && args.length > 0 ? `已放行并设置主题：${args}` : "已放行本会话。" };
  }

  if (name === "stop") {
    const cancelled = cancelQueuedTurns(conversationId);
    if (cancelled > 0) {
      return { handled: true, command: name, reply: `已撤销排队的 ${cancelled} 条消息，前面那轮继续跑。` };
    }
    await conversation.abort(context);
    return { handled: true, command: name, reply: "已中断当前任务。" };
  }

  if (name === "new") {
    const handoff = args.length > 0 ? args : undefined;
    await conversation.reset(handoff, context);
    return {
      handled: true,
      command: name,
      reply: handoff === undefined ? "已开新会话。历史还在存储里，记忆保留。" : `已开新会话，交接：「${handoff.slice(0, 80)}${handoff.length > 80 ? "…" : ""}」。`,
    };
  }

  if (name === "compact") {
    const started = await conversation.compact(undefined, context).catch((error: unknown) => {
      return { error: detailOf(error) };
    });
    if (started === undefined || "error" in started) {
      const detail = started === undefined ? "没有启动" : started.error;
      return { handled: true, command: name, reply: `压缩没起来：${detail}` };
    }
    return { handled: true, command: name, reply: "已开始压缩这段对话（后台任务）。" };
  }

  if (name === "steer") {
    if (args.length === 0) return { handled: true, command: name, reply: "用法：/steer 要它改的地方" };
    const submission = await conversation.submit(
      { type: "input", content: args, whenBusy: "steer", requestId: `steer:${input.channelKind}:${input.senderId}:${Date.now()}` },
      context,
    );
    return { handled: true, command: name, reply: `已插话（${submission.status ?? "accepted"}）。` };
  }

  if (name === "cost") {
    const budget = await runtime.budget(input.surfaceId);
    return { handled: true, command: name, reply: `今日花费 $${budget.spentToday.toFixed(2)}${budget.limit > 0 ? ` / $${budget.limit.toFixed(2)}` : "（不限）"}` };
  }

  if (name === "memory" || name === "memo") {
    if (name === "memory") {
      const memories = await runtime.memories(conversation);
      const global = renderNotes(memories.global, 10) ?? "暂无全局记忆";
      const chat = renderNotes(memories.chat, 10) ?? "暂无本会话记忆";
      return { handled: true, command: name, reply: `**全局记忆**\n${global}\n\n**本会话记忆**\n${chat}` };
    }
    const [sub = "", ...rest] = args.split(/\s+/);
    const body = rest.join(" ").trim();
    if (sub === "add") {
      if (body.length === 0) return { handled: true, command: name, reply: "用法：/memo add 内容" };
      const added = await addChatNote(harness, context, conversationId, body);
      return { handled: true, command: name, reply: added.added ? `已记住（共 ${added.total} 条）。` : `已经记过了（共 ${added.total} 条）。` };
    }
    if (sub === "del") {
      const index = Number(body);
      if (!Number.isInteger(index) || index <= 0) return { handled: true, command: name, reply: "用法：/memo del 序号" };
      const removed = await removeChatNote(harness, context, conversationId, index);
      return { handled: true, command: name, reply: removed.removed === undefined ? `没有第 ${index} 条。` : `已删除：${removed.removed}` };
    }
    if (sub === "clear") {
      const removed = await clearChatNotes(harness, context, conversationId);
      return { handled: true, command: name, reply: `已清空 ${removed} 条本会话记忆。` };
    }
    const notes = await chatNotes(harness, context, conversationId);
    const rendered = renderNotes(notes, 20);
    return { handled: true, command: name, reply: rendered === undefined ? "本会话还没有专属记忆。" : `${rendered}\n\n\`/memo add 内容\` · \`/memo del 序号\` · \`/memo clear\`` };
  }

  if (name === "model") {
    const catalog = runtime.models();
    const current = await conversation.agent(context).catch((error: unknown) => {
      return { error: detailOf(error) };
    });
    if ("error" in current) return { handled: true, command: name, reply: `读取模型失败：${current.error}` };
    const active = `${current.model?.provider ?? "?"}/${current.model?.modelId ?? "?"}（thinking ${current.thinkingLevel ?? "?"}）`;
    if (args.length === 0) {
      const sample = catalog.slice(0, 12).map((m) => `- ${m.provider}/${m.id}${m.reasoning ? " · reasoning" : ""}`).join("\n");
      return { handled: true, command: name, reply: `当前模型：${active}\n\n可用模型：\n${sample}\n\n切换：\`/model 模型id\` 或 \`/model default 模型id\`` };
    }
    const find = (query: string) => {
      const direct = query.includes("/") ? query : undefined;
      const [maybeProvider, maybeId] = direct === undefined ? [undefined, query] : direct.split("/", 2);
      return catalog.find((m) => direct !== undefined ? `${m.provider}/${m.id}` === direct : m.id === maybeId && (maybeProvider === undefined || m.provider === maybeProvider))
        ?? catalog.find((m) => m.id === query || `${m.provider}/${m.id}` === query);
    };
    const [kind = "", ...rest] = args.split(/\s+/);
    if (kind === "default") {
      const target = find(rest.join(" ").trim());
      if (target === undefined) return { handled: true, command: name, reply: `找不到模型：${rest.join(" ")}` };
      await runtime.setDefaultModel({ provider: target.provider, modelId: target.id });
      return { handled: true, command: name, reply: `默认模型已设为 ${target.provider}/${target.id}` };
    }
    if (kind === "thinking") {
      const level = rest.join(" ").trim();
      if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) {
        return { handled: true, command: name, reply: "用法：/model thinking off|minimal|low|medium|high|xhigh|max" };
      }
      const provider = current.model?.provider ?? catalog[0]?.provider ?? "magpie";
      const modelId = current.model?.modelId ?? catalog[0]?.id ?? "vendor/model-name";
      await runtime.setModel(conversation, { provider, modelId, thinkingLevel: level });
      return { handled: true, command: name, reply: `本会话 thinking 已设为 ${level}` };
    }
    const target = find(args);
    if (target === undefined) return { handled: true, command: name, reply: `找不到模型：${args}` };
    await runtime.setModel(conversation, { provider: target.provider, modelId: target.id });
    return { handled: true, command: name, reply: `本会话模型已切换为 ${target.provider}/${target.id}` };
  }

  if (name === "project") {
    const projects = await runtime.projects();
    const currentId = await runtime.projectOfConversation(conversationId);
    const current = projects.find((project) => project.id === currentId);
    if (args.length === 0) {
      const lines = projects.map((project) => `${project.id === currentId ? "•" : "-"} ${project.name}`).join("\n");
      return { handled: true, command: name, reply: `当前仓库：${current?.name ?? "workspace"}\n\n${lines || "（未登记仓库）"}\n\n切换：\`/project 名字\`` };
    }
    if (!input.isOwner) return { handled: true, command: name, reply: `只有 ${ownerName} 能切换仓库。` };
    const switched = await runtime.switchProject(conversationId, args);
    if ("error" in switched) return { handled: true, command: name, reply: `切换失败：${switched.error}${switched.candidates.length > 0 ? `（候选：${switched.candidates.join(", ")}）` : ""}` };
    return { handled: true, command: name, reply: `已切换到 ${switched.project.name}（${switched.branch}）` };
  }

  if (name === "id") {
    const defaultModel = await runtime.defaultModel().catch((error: unknown) => {
      return { error: detailOf(error) };
    });
    const model = defaultModel === undefined ? "?" : "error" in defaultModel ? "?" : `${defaultModel.provider}/${defaultModel.modelId}`;
    return { handled: true, command: name, reply: `surface: ${input.surfaceId}\nconversation: ${conversationId}\nmodel: ${model}` };
  }

  if (name === "ketchup") {
    const digest = await collectKetchup(harness, context);
    return { handled: true, command: name, reply: formatKetchup(digest) };
  }

  if (name === "digest") {
    return { handled: true, command: name, reply: await collectDigest(harness, context) };
  }

  if (name === "proactive") {
    const mode = args.trim();
    if (mode === "off" || mode === "observe" || mode === "auto") {
      await setProactive(harness, context, conversationId, mode as ProactiveMode);
      return { handled: true, command: name, reply: `主动消息模式已设为 ${mode}` };
    }
    const current = await proactiveOf(harness, context, conversationId);
    return { handled: true, command: name, reply: `当前主动消息模式：${current}\n用法：/proactive off|observe|auto` };
  }

  return { handled: false };
}

/** Access check helper shared by channels that authorize a sender against a surface. */
export async function senderMayUseSurface(
  harness: Harness,
  context: Context,
  surfaceId: string,
  senderId: string,
  ownerIds: readonly string[],
): Promise<{ allowed: boolean; owner: boolean; reason?: string }> {
  const owner = ownerIds.includes(senderId);
  if (owner) return { allowed: true, owner: true };
  const access = await chatAccess(harness, context);
  const level = levelOf(surfaceId, access, []);
  if (level === "closed") return { allowed: false, owner: false, reason: "surface is closed" };
  return { allowed: true, owner: false };
}

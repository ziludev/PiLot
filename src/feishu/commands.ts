import { config } from "../config.ts";
import { context } from "../runtime-types.ts";
import { runInFlight } from "../core/live.ts";
import { log, logError } from "../log.ts";
import { collectKetchup, formatKetchup } from "../core/ketchup.ts";
import { collectDigest } from "../extensions/digest.ts";
import { dead as deadLetters, discard as discardDead, drain as drainOutbox, pending as pendingOutbox, redrive, releaseHeld } from "../core/outbox.ts";
import { agentName } from "../core/identity.ts";
import { SurfaceMetaDoc } from "../core/surface-meta.ts";
import { setChatLevel, setChatTopic, proactiveOf, setProactive } from "../core/access.ts";
import { addChatNote, chatNotes, clearChatNotes, removeChatNote } from "../extensions/memory.ts";
import { parseSteer, parseModelCommand, resolveModelPick, pickModelChoices, speakerTag, senderName } from "./parsing.ts";
import type { AgentRuntime } from "../runtime-types.ts";
import type { FeishuDelivery } from "./delivery.ts";
import type { IncomingMessage, ParsedContent } from "./parsing.ts";
import type { UserContent } from "./turn-queue.ts";
import { idNumber } from "../ids.ts";

export interface EarlyCommandDeps {
  groupInstructions: (topic?: string, viewer?: "owner" | "member") => string;
  isOwner: boolean;
  message: NonNullable<IncomingMessage["message"]> & { message_id: string; chat_id: string };
  openGroup: (chatId: string, instructions: string) => Promise<void>;
  ownerName: string;
  runtime: AgentRuntime;
  sendHeld: FeishuDelivery["sendHeld"];
  sendText: FeishuDelivery["sendText"];
  text: string;
}

export interface CommandDeps {
  text: string;
  HELP: string;
  buildUserContent: (
    message: NonNullable<IncomingMessage["message"]>,
    parsed: ParsedContent,
    speaker?: string,
  ) => Promise<UserContent>;
  chatId: string;
  conversation: Awaited<ReturnType<AgentRuntime["conversationFor"]>>;
  event: IncomingMessage;
  isOwner: boolean;
  mentionFor: (event: IncomingMessage, message: NonNullable<IncomingMessage["message"]>) => string | undefined;
  message: NonNullable<IncomingMessage["message"]> & { message_id: string; chat_id: string };
  ownerName: string;
  parsed: ParsedContent;
  replyCard: FeishuDelivery["replyCard"];
  runtime: AgentRuntime;
  say: (text: string) => Promise<void>;
  sendText: FeishuDelivery["sendText"];
  senderId: string;
  stopConversation: (
    runtime: AgentRuntime,
    conversationId: number,
    options?: { all?: boolean },
  ) => Promise<{ cancelled: number; aborted: boolean }>;
  threadFor: (message: NonNullable<IncomingMessage["message"]>) => Promise<boolean>;
  threadKey?: string;
}

export async function runEarlyCommands({
  groupInstructions,
  isOwner,
  message,
  openGroup,
  ownerName,
  runtime,
  sendHeld,
  sendText,
  text,
}: EarlyCommandDeps): Promise<boolean> {
    if (text.trim() === "/allow" && isOwner) {
      if (message.chat_type === "p2p") {
        // A p2p chat has exactly one other person in it, so opening it opens it to them.
        await setChatLevel(runtime.harness, context, message.chat_id, "owner");
        await sendText(message.chat_id, "已把本会话加入白名单。");
        return true;
      }
      await openGroup(message.chat_id, groupInstructions());
      await sendText(
        message.chat_id,
        `已把本群开放：群里所有人都能用，查代码、查 test/prod 的库和日志都能做；改文件、写库、看密钥只有 ${ownerName} 能做，会被直接拒。`,
      );
      return true;
    }
    if (text.trim() === "/allow") {
      // Only the owner authorizes a chat. A closed group hears nothing: telling its members who is
      // in charge is an authorization notice, and that conversation belongs in the owner's DM.
      return true;
    }
    if (text.trim() === "/close" && isOwner) {
      // The level goes back to closed, so an opened group can be shut without editing .env.
      await setChatLevel(runtime.harness, context, message.chat_id, "closed");
      await sendText(message.chat_id, "已关闭本群的访问：之后这里 @我 不会有回应。再发 /allow 可以重新开放。");
      return true;
    }
    const openMatch = /^\/open(?:\s+([\s\S]+))?$/i.exec(text.trim());
    if (openMatch !== null && isOwner) {
      const topic = (openMatch[1] ?? "").trim();
      const conversation = await runtime.conversationFor(message.chat_id);
      await setChatTopic(runtime.harness, context, idNumber(conversation.id), topic.length > 0 ? topic : undefined);
      await openGroup(message.chat_id, groupInstructions(topic.length > 0 ? topic : undefined));
      await sendText(
        message.chat_id,
        `已把本群开放给所有成员${topic.length > 0 ? `（主题：${topic}）` : ""}：查代码、查 test/prod 的库和日志都能做；改文件、写库、看密钥只有 ${ownerName} 能做，会被直接拒。`,
      );
      return true;
    }
    if (isOwner && text.trim().startsWith("/proactive")) {
      const arg = text.trim().split(/\s+/)[1] ?? "";
      const conversation = await runtime.conversationFor(message.chat_id);
      const conversationId = idNumber(conversation.id);
      if (arg === "") {
        const mode = await proactiveOf(runtime.harness, context, conversationId);
        await sendText(
          message.chat_id,
          `主动消息：${
            mode === "auto" ? "auto（照常发）" : mode === "observe" ? "observe（先攒着，/outbox flush 才发）" : "off（不发，直接丢）"
          }\n改：/proactive off | observe | auto`,
        );
        return true;
      }
      if (arg !== "off" && arg !== "observe" && arg !== "auto") {
        await sendText(message.chat_id, "用法：/proactive off | observe | auto");
        return true;
      }
      await setProactive(runtime.harness, context, conversationId, arg);
      await sendText(
        message.chat_id,
        arg === "auto"
          ? "主动消息恢复：后台跑完、提醒、日报照常发到这里。"
          : arg === "observe"
            ? "主动消息先攒着不发：/outbox 看，/outbox flush 发。"
            : "主动消息关掉了：后台跑完、提醒、日报都不发到这里，只记日志。",
      );
      return true;
    }
    const outboxText = text.trim();
    if (isOwner && (outboxText === "/outbox" || outboxText.startsWith("/outbox "))) {
      const [, verb, target] = outboxText.split(/\s+/);
      if (verb === "flush") {
        const released = await releaseHeld(runtime.harness, context);
        await drainOutbox(runtime.harness, context, sendHeld).catch((error: unknown) =>
          logError("feishu", "outbox flush failed", error),
        );
        await sendText(message.chat_id, released === 0 ? "没有攒着的消息。" : `放出了 ${released} 条，正在发。`);
        return true;
      }
      if (verb === "retry" || verb === "drop") {
        const id = target === undefined || target === "all" ? undefined : target;
        if (verb === "retry" && id === undefined && target === undefined) {
          await sendText(message.chat_id, "用法：/outbox retry <id|all>");
          return true;
        }
        const moved =
          verb === "retry"
            ? await redrive(runtime.harness, context, id)
            : await discardDead(runtime.harness, context, id);
        await sendText(
          message.chat_id,
          moved === 0
            ? `没有这条死信：${target}`
            : verb === "retry"
              ? `放回队列 ${moved} 条，15 秒内会重发。`
              : `丢掉 ${moved} 条死信。`,
        );
        return true;
      }
      if (verb !== undefined) {
        await sendText(message.chat_id, "用法：/outbox [flush|retry <id|all>|drop <id|all>]");
        return true;
      }
      const waiting = await pendingOutbox(runtime.harness, context);
      const dead = await deadLetters(runtime.harness, context);
      const mine = waiting.filter((entry) => entry.chatId === message.chat_id);
      const mineDead = dead.filter((entry) => entry.chatId === message.chat_id);
      const others = waiting.length - mine.length;
      if (mine.length === 0 && mineDead.length === 0) {
        await sendText(
          message.chat_id,
          others === 0 ? "outbox 是空的：没有等着的消息。" : `本会话没有，别的会话还有 ${others} 条。`,
        );
        return true;
      }
      const lines = mine.slice(0, 5).map((entry) => {
        const when = new Date(entry.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
        const state = entry.paused === true ? "攒着" : `重试 ${entry.attempts} 次`;
        return `· ${when}（${state}）${entry.text.replace(/\s+/g, " ").slice(0, 60)}`;
      });
      const deadLines = mineDead.slice(0, 3).map((entry) => {
        const why = entry.reason === "age" ? "超过 24h" : entry.reason === "overflow" ? "队列已满挤出" : `失败 ${entry.attempts} 次`;
        return `· 死信 ${entry.id}（${why}）${entry.text.replace(/\s+/g, " ").slice(0, 40)}`;
      });
      await sendText(
        message.chat_id,
        [
          `outbox 有 ${mine.length} 条${others > 0 ? `（别的会话还有 ${others} 条）` : ""}：`,
          ...lines,
          ...(mine.length > 5 ? [`…还有 ${mine.length - 5} 条`] : []),
          ...(mineDead.length > 0
            ? [
                "",
                `发不出去的 ${mineDead.length} 条（死信）：`,
                ...deadLines,
                ...(mineDead.length > 3 ? [`…还有 ${mineDead.length - 3} 条`] : []),
                "重发 /outbox retry <id|all>，丢掉 /outbox drop <id|all>。",
              ]
            : []),
          ...(mine.some((entry) => entry.paused === true) ? ["", "攒着的用 /outbox flush 发出去。"] : []),
        ].join("\n"),
      );
      return true;
    }

  return false;
}

export async function runCommands({
  text,
  HELP,
  buildUserContent,
  chatId,
  conversation,
  event,
  isOwner,
  mentionFor,
  message,
  ownerName,
  parsed,
  replyCard,
  runtime,
  say,
  sendText,
  senderId,
  stopConversation,
  threadFor,
  threadKey,
}: CommandDeps): Promise<boolean> {
    const command = text.trim().replace(/^@\S*\s*/, "");

    if (/^\/(help|帮助)$/i.test(command)) {
      await replyCard(message.message_id, HELP, "💡 命令一览", {
        thread: await threadFor(message),
        mention: mentionFor(event, message),
      });
      return true;
    }
    // `/new 交接内容` starts the new context with that line as its user message, so the next turn
    // picks up where the old one left off instead of starting blank.
    const resetMatch = /^\/(?:new|reset|新会话|清空)(?:\s+([\s\S]*))?$/i.exec(command);
    if (resetMatch !== null) {
      const handoff = (resetMatch[1] ?? "").trim();
      await conversation.reset(handoff.length === 0 ? undefined : handoff, context);
      await sendText(
        chatId,
        handoff.length === 0
          ? "已开新会话。历史还在存储里，长期记忆也保留。"
          : `已开新会话，交接：「${handoff.slice(0, 80)}${handoff.length > 80 ? "…" : ""}」。下一句话我接着这个做。`,
      );
      return true;
    }
    if (/^\/(compact|压缩)$/i.test(command) && isOwner) {
      // A durable task: it may take a while, so the card is not held open for it.
      const started = await conversation.compact(undefined, context).catch((error: unknown) => {
        logError("feishu", "could not start compaction", error);
        return undefined;
      });
      await sendText(
        chatId,
        started === undefined ? "压缩没起来，看日志。" : "已开始压缩这段对话（后台任务），好了这里会多一条记录。",
      );
      return true;
    }
    // A digest, not a log: what moved since the owner last looked, and what waits on them.
    // Owner only, because the approval lines name the owner's own tool calls.
    if (/^\/(ketchup|进度|怎么样了)$/i.test(command)) {
      if (!isOwner) {
        await say(`只有 ${ownerName} 能看这个。`).catch((error: unknown) => logError("feishu", "could not send ketchup owner notice", error));
        return true;
      }
      const digest = await collectKetchup(runtime.harness, context);
      await replyCard(message.message_id, formatKetchup(digest), "📋 回顾", {
        thread: await threadFor(message),
        mention: mentionFor(event, message),
      });
      return true;
    }
    if (/^\/(digest|早报|昨晚)$/i.test(command)) {
      if (!isOwner) {
        await say(`只有 ${ownerName} 能看这个。`).catch((error: unknown) => logError("feishu", "could not send digest owner notice", error));
        return true;
      }
      const body = await collectDigest(runtime.harness, context);
      await replyCard(message.message_id, body, "🌅 早报", {
        thread: await threadFor(message),
        mention: mentionFor(event, message),
      });
      return true;
    }
    if (/^\/(stop|abort|停止|中断)$/i.test(command)) {
      const outcome = await stopConversation(runtime, idNumber(conversation.id));
      await say(
        outcome.cancelled > 0
          ? `已撤销排队的 ${outcome.cancelled} 条消息，前面那轮继续跑。`
          : "已中断当前任务。",
      );
      return true;
    }
    const modelAsk = /^\/(?:model|模型)(?:\s+([\s\S]*))?$/i.exec(command);
    if (modelAsk !== null) {
      if (!isOwner) {
        await say(`只有 ${ownerName} 能换模型。`).catch((error: unknown) => logError("feishu", "could not send model owner notice", error));
        return true;
      }
      const agent = await conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read agent for /model", error); return undefined; });
      const provider = agent?.model?.provider ?? config.model.provider;
      const modelId = agent?.model?.modelId ?? config.model.modelId;
      const thinking = agent?.thinkingLevel ?? config.thinkingLevel;
      const catalog = runtime.models();
      const ask = parseModelCommand(modelAsk[1] ?? "");

      if (ask.kind === "list") {
        const defaultModel = await runtime.defaultModel().catch((error: unknown) => { logError("feishu", "could not read default model", error); return undefined; });
        const defaultId = defaultModel?.modelId;
        // Five buttons fit a card; the rest is `/model <id>`.
        const picks = pickModelChoices(catalog, provider, modelId, defaultId);
        const lines = [
          `当前：\`${provider}/${modelId}\` · thinking **${thinking}**`,
          defaultId === undefined || defaultId.length === 0 ? "" : `默认：\`${defaultId}\`（新会话用它）`,
          "",
          "点一个换本会话，或 `/model <id>`、`/model thinking high`、`/model default <id>`",
        ].filter((line) => line.length > 0);
        await replyCard(
          message.message_id,
          lines.join("\n"),
          "🤖 模型",
          {
            thread: await threadFor(message),
            mention: mentionFor(event, message),
            buttons: picks.map((entry) => ({
              // The gateway routes by prefix (auto/, sitin-deepseek/, sitin-glm/) and the same model
              // name exists under several of them, so the whole id goes on the button.
              label: entry.provider === provider ? entry.id : `${entry.provider}/${entry.id}`,
              value: { kind: "set-model", conversationId: idNumber(conversation.id), provider: entry.provider, modelId: entry.id },
              type: entry.provider === provider && entry.id === modelId ? ("primary" as const) : ("default" as const),
            })),
          },
        );
        return true;
      }

      if (ask.kind === "default") {
        const entry = resolveModelPick(catalog, ask.modelId, provider);
        if (entry === undefined) {
          await say(`没有这个模型：${ask.modelId}\n可用的有：${catalog.slice(0, 6).map((item) => item.id).join("、")}`).catch((error: unknown) => logError("feishu", "could not reply unknown default model", error));
          return true;
        }
        await runtime.setDefaultModel({ provider: entry.provider, modelId: entry.id });
        await say(`默认模型已改为 ${entry.provider}/${entry.id}（新会话生效，当前会话不变）`);
        return true;
      }

      if (ask.kind === "thinking") {
        const currentEntry = resolveModelPick(catalog, `${provider}/${modelId}`, provider) ?? resolveModelPick(catalog, modelId, provider);
        const levels = currentEntry?.thinkingLevels ?? [];
        if (levels.length > 0 && !levels.includes(ask.level)) {
          await say(`思考档位只能是：${levels.join(" / ")}`).catch((error: unknown) => logError("feishu", "could not reply invalid thinking level", error));
          return true;
        }
        await runtime.setModel(conversation, { provider, modelId, thinkingLevel: ask.level });
        await say(`本会话 thinking 改为 ${ask.level}（下一轮生效）`);
        return true;
      }

      const entry = resolveModelPick(catalog, ask.modelId, provider);
      if (entry === undefined) {
        await say(`没有这个模型：${ask.modelId}\n可用的有：${catalog.slice(0, 6).map((item) => item.id).join("、")}`).catch((error: unknown) => logError("feishu", "could not reply unknown model", error));
        return true;
      }
      await runtime.setModel(conversation, { provider: entry.provider, modelId: entry.id, thinkingLevel: thinking });
      await say(`本会话已切到 ${entry.provider}/${entry.id}（下一轮生效）`);
      return true;
    }

    if (/^\/(cost|花费|额度)$/i.test(command)) {
      const budget = await runtime.budget(chatId);
      const limit = budget.limit <= 0 ? "未设上限" : `$${budget.limit.toFixed(2)}`;
      await say(`今日花费 $${budget.spentToday.toFixed(4)} / ${limit}`);
      return true;
    }

    // Steering bends a run that is already going, which is why it is a command and not what a
    // message does by default: a stray "对了…" sent mid-run should wait its turn, not redirect work
    // in flight. Queued messages are the normal path and they cost nothing to correct.
    const steerText = parseSteer(command);
    if (steerText === "") {
      await say("用法：/steer 要它改的地方（这条会插进正在跑的那一轮）");
      return true;
    }
    if (steerText !== undefined) {
      // Nothing running: the words are just a message. Starting a run from a steer would need its
      // own card and its own answer delivery, which is the path below — so take that path.
      if (await runInFlight(conversation).catch(() => false)) {
        const speaker =
          message.chat_type === "p2p"
            ? undefined
            : speakerTag(isOwner, senderId, isOwner ? undefined : await senderName(senderId).catch((error: unknown) => { logError("feishu", "could not resolve steer sender name", error); return undefined; }));
        const content = await buildUserContent(message, { ...parsed, text: steerText }, speaker);
        // The request id is the message id, so a redelivered event steers once, not twice.
        const steered = await conversation.submit(
          { type: "input", content, whenBusy: "steer", requestId: `steer:${message.message_id}` },
          context,
        );
        log("feishu", "steered a running turn", {
          chatId,
          conversationId: conversation.id,
          submissionId: steered.id,
          status: steered.status,
        });
        await say("已插话：这一轮在下个工具调用边界看到它（要是它已经收尾了，就并进收尾）。");
        return true;
      }
      parsed.text = steerText;
    }
    if (/^\/(memory|记忆)$/i.test(command)) {
      const memory = await runtime.memories(conversation);
      const render = (notes: Array<{ at: string; text: string }>, label: string): string =>
        notes.length === 0
          ? `${label}：空`
          : `${label}（${notes.length}）\n${notes
              .slice(-10)
              .map((note) => `- ${note.at.slice(0, 10)} ${note.text}`)
              .join("\n")}`;
      await replyCard(
        message.message_id,
        `${render(memory.global, "全局记忆")}\n\n${render(memory.chat, "当前对话")}`,
        "🧠 记忆",
      );
      return true;
    }
    if (/^\/(project|项目|projects?)(\s|$)/i.test(command)) {
      const wanted = command.replace(/^\/(project|项目|projects?)\s*/i, "").trim();
      const conversationId = idNumber(conversation.id);
      const projects = await runtime.projects();
      const currentId = await runtime.projectOfConversation(conversationId);

      if (wanted.length === 0) {
        const lines = projects.map(
          (project) => `- ${project.name}${project.id === currentId ? " ← 当前" : ""}\n  \`${project.path}\``,
        );
        await replyCard(
          message.message_id,
          `当前仓库：${projects.find((p) => p.id === currentId)?.name ?? "workspace"}\n\n${lines.join("\n")}\n\n切换：\`/project ${projects[0]?.name ?? "名字"}\``,
          "📦 项目",
          { thread: await threadFor(message), mention: mentionFor(event, message) },
        );
        return true;
      }
      if (!isOwner) {
        await say("只有 owner 能切仓库。");
        return true;
      }
      const result = await runtime.switchProject(conversationId, wanted);
      if ("error" in result) {
        await say(`${result.error}\n可选：${result.candidates.join("、") || "（无）"}`);
        return true;
      }
      await sendText(
        chatId,
        `已切到 ${result.project.name}\n目录：${result.dir}\n分支：${result.branch}\n上下文保留，接着说就行。`,
      );
      return true;
    }
    if (/^\/(memo|群记忆|本群记忆)(\s|$)/i.test(command)) {
      const arg = command.replace(/^\/(memo|群记忆|本群记忆)\s*/i, "").trim();
      const conversationId = idNumber(conversation.id);

      if (arg.length === 0) {
        const notes = await chatNotes(runtime.harness, context, conversationId);
        const body =
          notes.length === 0
            ? "本群还没有专属记忆。\n\n`/memo add 这个群只讨论 Android 客户端` 这样添加，模型每次回答都会看到。"
            : `本群专属记忆（${notes.length}）\n${notes
                .map((note, index: number) => `${index + 1}. ${note.text}`)
                .join("\n")}\n\n\`/memo add 内容\` · \`/memo del 序号\` · \`/memo clear\``;
        await replyCard(message.message_id, body, "📌 本群记忆", {
          thread: await threadFor(message),
          mention: mentionFor(event, message),
        });
        return true;
      }
      if (!isOwner) {
        await say("只有 owner 能改本群记忆。");
        return true;
      }
      if (/^clear$/i.test(arg)) {
        const removed = await clearChatNotes(runtime.harness, context, conversationId);
        await say(`已清空本群记忆（删除 ${removed} 条）。`);
        return true;
      }
      const del = arg.match(/^(?:del|delete|remove|删)\s+(\d+)$/i);
      if (del !== null) {
        const result = await removeChatNote(runtime.harness, context, conversationId, Number(del[1]));
        await sendText(
          chatId,
          result.removed === undefined
            ? `没有第 ${del[1]} 条（当前 ${result.total} 条）`
            : `已删除：${result.removed}\n还剩 ${result.total} 条`,
        );
        return true;
      }
      const text = arg.replace(/^(?:add|set|加|记)\s+/i, "").trim();
      const result = await addChatNote(runtime.harness, context, conversationId, text);
      await sendText(
        chatId,
        result.added
          ? `已记入本群记忆（共 ${result.total} 条）：${text}`
          : `这条已经在记忆里了（共 ${result.total} 条）`,
      );
      return true;
    }
    if (/^\/(id|会话)$/i.test(command)) {
      const currentProjectId = await runtime.projectOfConversation(idNumber(conversation.id));
      // The model belongs on this line: in a topic fork it can differ from the chat's, and
      // `fork: "asOf"` keeps it that way, so "which model answered here" needs an answer.
      const chatMeta = (await runtime.harness.snapshot(SurfaceMetaDoc, context).catch((error: unknown) => { logError("feishu", "could not snapshot surface meta for /id", error); return undefined; }))?.surfaces[chatId];
      const selfName = await agentName(runtime.harness, context).catch((error: unknown) => { logError("feishu", "could not read agent name for /id", error); return undefined; });
      const plan = await conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read agent plan for /id", error); return undefined; });
      const model = plan?.model === undefined ? `${config.model.provider}/${config.model.modelId}` : `${plan.model.provider}/${plan.model.modelId}`;
      const thinking = plan?.thinkingLevel ?? config.thinkingLevel;
      await sendText(
        chatId,
        [
          `chat: ${chatId}`,
          ...(chatMeta?.chatName === undefined
            ? []
            : [
                `name: ${chatMeta.chatName}${
                  chatMeta.chatOwner === undefined ? "" : ` · 群主 …${chatMeta.chatOwner.slice(-6)}`
                }${chatMeta.members === undefined ? "" : ` · ${chatMeta.members} 人`}`,
              ]),
          `conversation: ${conversation.id}${threadKey === undefined ? "" : `\nthread: ${threadKey}（已 fork）`}`,
          ...(selfName === undefined ? [] : [`agent: ${selfName}`]),
          `model: ${model} · thinking ${thinking}`,
          `project: ${(await runtime.projects()).find((project) => project.id === currentProjectId)?.name ?? "workspace"}`,
        ].join("\n"),
      );
      return true;
    }
  return false;
}


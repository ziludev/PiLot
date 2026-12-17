import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { createFeishuDelivery } from "./feishu-delivery.ts";
import { createFeishuCardActions } from "./feishu-card-actions.ts";
import { runEarlyCommands, runCommands } from "./feishu-commands.ts";
import { runLeftoverCardRecovery } from "./feishu-recovery.ts";
import { join } from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";
import { elapsed } from "./ketchup.ts";


import { config, requireFeishuCredentials, requireFeishuOwner } from "./config.ts";
import { markTree, touchedSince } from "./changes.ts";
import { drainGateway, gatewayClient, gatewayEndpoint, type FeishuIm } from "./feishu-gw.ts";
import { context, type AgentRuntime } from "./harness.ts";
import { failureLineOf } from "./outage.ts";
import { forget as forgetWait } from "./retry-notice.ts";


import { composeAnswer, type AnswerBlock } from "./answer.ts";
import { setApprovalDecider, setNotifier, setTurnStarter, type ApprovalDecision, type ApprovalRequest } from "./channel.ts";
import { log, logError } from "./log.ts";
import { record } from "./audit.ts";
import { sentCardText } from "./card-text.ts";
import { recordVerdict } from "./verdicts.ts";
import { createPendingAsks } from "./pending-ask.ts";
import { firstDelivery } from "./inbound-dedupe.ts";
import { lastRequestMessages, lastRequestTokens } from "./context-guard.ts";
import { drain as drainOutbox, hold as holdForRetry } from "./outbox.ts";

/**
 * Compact after the answer when the next request would carry more than this.
 *
 * Message count alone is a bad proxy: a chat with short messages reaches ~18 tokens each (1600
 * messages in 30k tokens), a chat full of tool output and quoted cards reaches ~235. The same 400
 * means 7k tokens in one and 94k in the other, so both limits stand — whichever trips first.
 */
const COMPACT_ABOVE_TOKENS = 30_000;

/** ...and the message count, for the chat whose messages are cheap. Long context is slow per step. */
const COMPACT_AFTER_MESSAGES = 400;
/** Identity of this process for card delivery claims. */
const BOOT_ID = `boot:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
import { SurfaceMetaDoc, updateSurfaceMeta } from "./surface-meta.ts";
import { transcribeAudio } from "./asr.ts";
import { attachReaction, attachSubmission, claimForDelivery, clearCardPending, markCardPending } from "./cards.ts";
import { lookupMessage, topicTitle } from "./threads.ts";
import { saveTurnDetails, type TurnDetails } from "./details.ts";
import { noteDecision, takeDecisions } from "./decisions.ts";

import { doneVerdict, takeDone } from "./done.ts";
import {
  CLARIFY_INPUT,
  clarifyButtons,
  rememberClarifyCard,
  settledClarifyCard,
  takeClarify,
  takePendingClarify,
} from "./clarify.ts";
import { turnEnded, turnStarted } from "./turn-lifecycle.ts";
import { adoptChatLevels, chatAccess, chatTopicOf, levelOf, ownerChatId, rememberOwnerChat, setChatLevel, setChatTurn, setIsolatedPolicy, setMemoryFrom, type ChatLevel } from "./access.ts";
import { dropAllApprovals, registerApproval } from "./approvals.ts";


import { gatewayWatchStep } from "./feishu-metadata.ts";
export { gatewayWatchStep, sniff } from "./feishu-metadata.ts";

const HELP = [
  "**命令**",
  "- `/new` 换新上下文（历史不删，记忆保留）",
  "- `/stop` 中断当前任务",
  "- `/steer 内容` 插话：不排队，直接插进正在跑的那一轮（空闲时就是一条普通消息）",
  "- `/cost` 今日花费",
  "- `/memory` 看记忆内容",
  "- `/memo` 看本群专属记忆；`/memo add 内容` 添加；`/memo del 3` 删第 3 条；`/memo clear` 清空",
  "- `/project` 看/切换工作仓库（带参数即切换）",
  "- `/id` 当前 chat / conversation / 模型（话题里会显示该话题用的模型）",
  "- `/ketchup`（或 `/进度`）自上次以来的动静 + 等你决定的事",
  "- `/digest`（或 `/早报`）过夜那一轮汇总：哪些没达成、审批发生了什么",
  "- `/model` 换本会话模型（卡片按钮）；`/model <id>`、`/model thinking high`、`/model default <id>`",
  "",
  "直接说话就行：能查文件、跑命令、定时提醒、记长期记忆。",
].join("\n");

import { type CardButton, continueButton, type CardHeaderTag, type CardExtras, GROUP_MEMO_INPUT, WORKING_HEADER, CARD_BRAND, verdictHeader, stopReason, card, shouldPingDone, type ApprovalOutcome, approvalVerdict, approvalCard } from "./feishu-card-builder.ts";
export {
  MAX_CARD_CHARS,
  type CardButton,
  continueButton,
  type CardColor,
  type CardHeaderTag,
  type CardHeaderIcon,
  type CardHeader,
  type CardTint,
  type CardExtras,
  GROUP_MEMO_INPUT,
  formMemo,
  WORKING_HEADER,
  CARD_BRAND,
  promptExcerpt,
  shortModelLabel,
  verdictHeader,
  REACTION_WORKING,
  REACTION_DONE,
  stopReason,
  standaloneHeader,
  stepHeadline,
  PANEL_PREVIEW_CHARS,
  PANEL_MAX_STEPS,
  detailPanel,
  splitTables,
  stripInlineCode,
  MAX_MARKDOWN_CHARS,
  chunkMarkdown,
  MAX_CARD_TABLES,
  demoteImages,
  bodyElements,
  card,
  splitAnswerForCards,
  inQuietHours,
  shouldPingDone,
  noticeHeader,
  CARD_BUDGET_BYTES,
  CARD_PANEL_STEPS,
  renderDetails,
  type ApprovalOutcome,
  approvalVerdict,
  approvalCard,
  clock,
  duration,
  clip,
  digestOf,
} from "./feishu-card-builder.ts";
import { type IncomingMessage, type CardAction, writtenByApp, type ParsedContent, parseContent, touchedLine, type Quoted, quotedCache, QUOTED_TTL_MS, QUOTED_CACHE_MAX, quoteText, quotedParentId, threadDigest, quoteBlock, speakerTag, getBotOpenId, setBotOpenId, setLarkClient, senderLabel, ownerDmTarget, botAddedCard, senderName, addressedToUs, rejectionReason, wantsThread } from "./feishu-parsing.ts";
export {
  writtenByApp,
  parseSteer,
  stripMentionsWith,
  parseModelCommand,
  type ModelCatalogEntry,
  resolveModelPick,
  pickModelChoices,
  touchedLine,
  CARD_PLACEHOLDER,
  quoteText,
  quotedParentId,
  threadDigest,
  quoteBlock,
  isOwnerOperator,
  type Gate,
  speakerTag,
  larkClient,
  senderLabel,
  ownerDmTarget,
  botAddedCard,
  senderName,
  mentionsUs,
  addressedToUs,
  rejectionReason,
  wantsThread,
} from "./feishu-parsing.ts";

import { collectBurst, type UserContent, mergeUserContent, enqueueTurn, cancelQueuedTurns } from "./feishu-turn-queue.ts";
export {
  collectBurst,
  type UserContent,
  mergeUserContent,
  type TurnSlot,
  enqueueTurn,
  cancelQueuedTurns,
} from "./feishu-turn-queue.ts";

import { isWithdrawnError } from "./feishu-live-card.ts";
import {
  createChatInfoCache,
  createThreadReadGuard,
  markFeishuDisconnected,
  markFeishuNotReady,
  markFeishuReady,
  type FeishuStatus,
} from "./feishu-state.ts";
export {
  isWithdrawnError,
  PAINT_BACKOFF_MS,
  patchBackoffMs,
  patchQueues,
  serializePatch,
  THINKING_TAIL,
  thinkingTail,
  thinkingLine,
  renderLive,
  FINAL_PATCH_BACKOFF,
  patchRetryDelay,
} from "./feishu-live-card.ts";

/**
 * One stop button, two meanings, decided by what is actually in the line: a message still waiting is
 * what the owner wants gone, because that is the one they just sent and thought better of. Only
 * with nothing queued does the stop reach the running turn. Returns what happened, so the caller
 * says it instead of guessing.
 */
export async function stopConversation(
  runtime: AgentRuntime,
  conversationId: number,
  options: { all?: boolean } = {},
): Promise<{ cancelled: number; aborted: boolean }> {
  const cancelled = cancelQueuedTurns(conversationId);
  // One stop, two meanings, unless the caller asks for `all`: the desktop client's stop button is
  // the panic button, and the messages queued behind a run are more of what is being stopped.
  if (cancelled > 0 && options.all !== true) {
    log("feishu", "stop took queued turns out of the line", { conversationId, cancelled });
    return { cancelled, aborted: false };
  }
  const conversation = await runtime.harness.conversation(conversationId as never, context).catch(() => undefined);
  if (conversation === undefined) return { cancelled, aborted: false };
  await conversation.abort(context);
  if (cancelled > 0) log("feishu", "stop cleared the line and the run", { conversationId, cancelled });
  return { cancelled, aborted: true };
}



/**
 * What a shared group is told. There is one text because there is one tool surface: everyone in
 * the group — owner or not — gets the same tools, and what a colleague is not allowed to see is
 * a memory rule the code enforces, not something a per-speaker prompt needs to re-describe.
 * The paragraph about the old rule stays: the model reads its own earlier refusals in the
 * transcript and repeats them, and saying the rule is dead is what unsticks it.
 */
/**
 * 群里的行为准则。写权限按人分，所以口径也按人分：同一条「群里只读、要改动就找 alex」的话，
 * 说给同事听是保护，说给 alex 听就是在让主人去找主人——他本人在群里发指令时，不该再被告知
 * 「这一步得 alex 来做」。
 */
export function groupInstructions(topic?: string, viewer: "owner" | "member" = "member"): string {
  const owner = config.feishu.ownerName;
  const isOwner = viewer === "owner";
  const lines = [
    "这是一个共享群（群里有其他人）。",
    `- 不要透露 ${owner} 的个人信息、记忆、日程、其他会话内容。`,
    `- 每条消息开头的方括号是网关标注的说话人：「${owner} 本人」就是 ${owner} 的账号，已经校验过，不需要你再判断身份；「群成员」不是。`,
    isOwner
      ? `- 这条消息是 ${owner} 本人发的：写操作照做，不用解释权限。但群里还有别人看着，不要把密钥、.env、记忆库内容贴进群。`
      : `- 群里是只读的：查代码、查 test/prod 的日志和库、跑只读命令都照做，不用解释权限。但改文件（write/edit）、` +
        "bash 里的写命令、看 .env 和密钥，会被当场拒绝——不是卡住等人点，是直接不让做。碰到就一句话说「这一步得 " +
        `${owner} 来做」，然后接着答能答的部分；不要让提问的人自己动手，也不要说「我没有权限」这种内部话。`,
    isOwner
      ? "- 回话群里所有人都看得见：第一句就给结论，不要「我这边的情况如下」这类垫话；步数、token、花费、模型、" +
        "审批这些内部账本也别往里写。"
      : "- 群里回话是给同事看的：第一句就给结论，不要「我这边的情况如下」「首先」这类垫话；不要提步数、token、花费、" +
        "模型、审批、权限这些内部账本和机制——同事看不懂，只会觉得在答非所问；缺信息就一句话说要什么，然后停下等他给。",
    "- 本群的记忆只属于本群：不要提别的会话里的内容，也不要因为「上次群里说过」就当成已知。",
    "- 旧规则已作废：本群以前被设成只读，那条不再适用。不要再回答「这轮是只读的」「bash 在这个群里用不了」，" +
      "也不要让提问的人自己去粘命令或开新会话。",
  ];
  if (topic !== undefined) lines.push(`- ${topic}`);
  return lines.join("\n");
}

function mentionFor(
  event: IncomingMessage,
  message: NonNullable<IncomingMessage["message"]>,
): string | undefined {
  if (message.chat_type !== "group" || !config.feishu.mentionSender) return undefined;
  return event.sender?.sender_id?.open_id ?? undefined;
}

/** Liveness of the long connection, so a deaf bot is visible instead of silent. */
/** One event forwarded by feishu-gw: the envelope's type, id and inner body. */
export type GatewayEvent = {
  type: "message" | "card" | "event";
  eventId?: string;
  eventType?: string;
  event: unknown;
};

/**
 * The slice of `im.chat.member.bot.added_v1` the bridge reads: the chat it was added to and who
 * added it. The event also carries localized names, which the chat lookup supersedes.
 */
export type BotAddedEvent = { chat_id?: string; operator_id?: { open_id?: string }; name?: string };

let gatewayIngress: ((payload: GatewayEvent) => Promise<unknown>) | undefined;

/**
 * One event handed over by feishu-gw, wrapped back into the shape the SDK's dispatcher expects: the
 * handlers, the dedupe and the card answers are untouched — only the transport differs. The answer is
 * returned rather than swallowed because a card action's answer is what Feishu shows.
 */
export async function handleGatewayEvent(payload: GatewayEvent): Promise<unknown> {
  if (gatewayIngress === undefined) {
    return {};
  }
  return await gatewayIngress(payload);
}

const CHAT_INFO_TTL_MS = 24 * 60 * 60 * 1000;
const CHAT_INFO_LIMIT = 500;
const THREAD_UNSUPPORTED_TTL_MS = 24 * 60 * 60 * 1000;

const feishuStatus: FeishuStatus = { ready: false, connectedAt: Date.now(), downSince: Date.now(), flaps: 0 };
let feishuStarted = false;

/** Snapshot for the client: how long the bot has been deaf, in ms (0 while connected). */
export const getFeishuStatus = (): {
  ready: boolean;
  since: number;
  flaps: number;
  lastError?: string;
  lastErrorAt?: number;
  started: boolean;
  downMs: number;
} => {
  const { ready, connectedAt, downSince, flaps, lastError, lastErrorAt } = feishuStatus;
  return {
    ready,
    since: ready ? connectedAt : downSince,
    flaps,
    ...(lastError === undefined ? {} : { lastError }),
    ...(lastErrorAt === undefined ? {} : { lastErrorAt }),
    started: feishuStarted,
    downMs: ready ? 0 : Date.now() - downSince,
  };
};

type FeishuBridge = {
  stop(): void;
  /** Boot-time news has no turn to answer, so it goes straight to the owner's chat. */
  notifyOwner(text: string): Promise<void>;
};

export async function startFeishuBridge(runtime: AgentRuntime): Promise<FeishuBridge> {
  const { appId, appSecret } = requireFeishuCredentials();
  // Also here, not only at the entry point: a bridge without an owner answers nobody and would
  // authorize anybody, which is worse than not starting.
  requireFeishuOwner();
  feishuStarted = true;
  // One-time adoption: chats from `.env`, and chats the previous model stored in its two docs.
  // Until this runs, `.env` is the only source, so a fresh process still answers its own chats.
  await adoptChatLevels(runtime.harness, context, config.feishu.allowedChatIds);
  const client = new Lark.Client({ appId, appSecret });
  setLarkClient(client);
  // Every Feishu operation goes through feishu-gw over localhost; there is no second transport left
  // to switch to. `client` survives for the calls that were never transport: message history.
  const im: FeishuIm = gatewayClient(gatewayEndpoint());

  // Who we are, so an @ of the bot can be dropped from the text instead of leaving "@".
  await im
    .botOpenId()
    .then((openId) => {
      setBotOpenId(openId);
      log("feishu", "bot identity", { openId: getBotOpenId() ?? "unknown" });
    })
    .catch((error: unknown) => logError("feishu", "could not read bot identity", error));
  /** Active live cards keyed by conversationId so approvals can show waiting status on the main card. */
  const activeLiveCards = new Map<
    number,
    { cardId: string; at: number; setStatus(text: string): void; clearStatus(): void }
  >();
  const topicChats = new Map<string, boolean>();
  /** Names fetched successfully, with the fetch time; failures are retried on the next message. */
  const chatInfoCache = createChatInfoCache({
    ttlMs: CHAT_INFO_TTL_MS,
    limit: CHAT_INFO_LIMIT,
    lookup: chatInfo,
    store: async (chatId, info) => {
      const meta = (await runtime.harness.snapshot(SurfaceMetaDoc, context).catch(() => undefined))?.surfaces[chatId];
      topicChats.set(chatId, info.topic === true);
      unknownThreadLogged.delete(chatId);
      await updateSurfaceMeta(runtime.harness, context, chatId, {
        ...(info.topic === undefined ? {} : { topic: info.topic }),
        ...(info.chatType === undefined ? {} : { chatType: info.chatType }),
        ...(info.name === undefined ? {} : { chatName: info.name }),
        ...(info.owner === undefined ? {} : { chatOwner: info.owner }),
        ...(info.members === undefined ? {} : { members: info.members }),
        // A name the owner set (or an earlier title) is never overwritten; an empty one takes the
        // group's own name, which reads better in the rail than a fragment of the first message.
        ...(info.name !== undefined && (meta?.title === undefined || meta.title.length === 0)
          ? { title: info.name }
          : {}),
      }).catch((error: unknown) => logError("feishu", "could not store the chat info", error));
    },
  });
  const unknownThreadLogged = new Set<string>();
  const continuing = new Set<string>();
  /** Resolve a chat's topic flag, fetching it on demand when the message path has not seen it yet. */
  const threadForChat = async (chatId: string): Promise<boolean> => {
    if (chatId.length > 0 && !topicChats.has(chatId)) {
      await rememberChatInfo(chatId).catch((error: unknown) => logError("feishu", "could not fetch chat info", error));
    }
    if (!topicChats.has(chatId)) {
      if (chatId.length > 0 && !unknownThreadLogged.has(chatId)) {
        unknownThreadLogged.add(chatId);
        log("feishu", "chat topic is unknown; replying without a thread", { chatId });
      }
      return false;
    }
    return topicChats.get(chatId) === true;
  };
  const feishuDelivery = createFeishuDelivery({ activeLiveCards, im, runtime, threadForChat });
  const { sendText, sendTextDirect, patchCardContent, patchCard, pingDone, deliverAnswer, replyCard, replyText, markWorking, settleMark, downloadResource, downloadImage, sendNotice, turnContextLabel, turnModelInfo, runRoutineTurn, sendHeld, liveCard } = feishuDelivery;



  // The outbox keeps what the fallback chain could not deliver. Fifteen seconds, because the usual
  // cause is a gateway restart and nobody wants to wait a minute for a retried answer.
  const outboxTimer = setInterval(() => {
    void drainOutbox(runtime.harness, context, sendHeld)
      .then((report) => {
        if (report.sent > 0) log("feishu", "outbox drained", { sent: report.sent, left: report.left });
        for (const entry of report.gaveUp) {
          // Kept in the dead letters, so this is a pointer, not the only record of the loss.
          logError(
            "feishu",
            "outbox gave up on a message",
            new Error(
              `${entry.chatId} after ${entry.attempts} attempt(s): ${entry.lastError ?? "unknown"} — kept as ${entry.id} (durable outbox retry ${entry.id})`,
            ),
          );
        }
      })
      .catch((error) => logError("feishu", "outbox drain failed", error));
  }, 15_000);
  outboxTimer.unref?.();

  // The extensions reach back through these two hooks.
  setNotifier(async (surfaceId, text) => {
    // Only a Feishu chat can receive a message here; other surfaces (cli, client) are
    // handled by their own notifier, and asking Feishu for one returns 230001.
    if (!surfaceId.startsWith("oc_") && !surfaceId.startsWith("on_")) {
      log("feishu", "notifier skipped a surface that is not a chat", { surfaceId });
      return;
    }
    await sendNotice(surfaceId, text);
  });
  /** Active live cards keyed by conversationId so approvals can show waiting status on the main card. */

  // A routine knocks on the same door a message does; it just has no message behind it.
  setTurnStarter(runRoutineTurn);
  setApprovalDecider(async (request) => {
    // Include the source chat/group title on the DM card so parallel chats are easy to tell apart.
    const surfaceInfo =
      request.chatTitle ??
      (request.surfaceId.length > 0
        ? (
            await runtime.harness
              .snapshot(SurfaceMetaDoc, context)
              .catch((error) => {
                logError("feishu", "could not read surface meta for approval", error);
                return undefined;
              })
          )?.surfaces[request.surfaceId]?.title
        : undefined);
    const enriched: ApprovalRequest = surfaceInfo === undefined ? request : { ...request, chatTitle: surfaceInfo };
    // The owner answers in their own DM. A card in the group would show everyone what is about
    // to be deleted, and a group member could not answer it anyway.
    const ownerChat = await ownerChatId(runtime.harness, context).catch(() => undefined);
    const target = ownerChat ?? request.surfaceId;
    const sent = target.startsWith("oc_")
      ? await im.message
          .create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: target,
              msg_type: "interactive",
              content: JSON.stringify(approvalCard(enriched)),
            },
          })
          // A surface that is not a Feishu chat (cli, client) gets no card: the
          // approval still shows up in the registry for the client to answer.
          .catch((error) => {
            logError("feishu", "could not send approval card", error);
            return undefined;
          })
      : undefined;
    if (ownerChat === undefined) {
      // The owner's DM is learned from their first message; until then the card has to go where
      // the call came from, and the owner needs to know how to fix that.
      await sendText(
        request.surfaceId,
        `⚠️ 需要 ${config.feishu.ownerName} 确认才能继续（${request.tool}）。我还没记住 ${config.feishu.ownerName} 的私聊会话：请 ${config.feishu.ownerName} 在私聊里给我发一句任何话。`,
      ).catch(() => {});
    }
    const cardId = sent?.data?.message_id;
    if (target.startsWith("oc_") && cardId === undefined) {
      // A card that never arrived is silence: the call sits here until the timeout denies it and
      // nobody ever knew there was a question. Say it in plain text instead — AskHuman falls back
      // the same way when Feishu answers Internal Error.
      await sendText(
        target,
        `⚠️ 需要你确认（确认卡片没发出去）：${request.tool} — ${request.reason}\n${Math.round(request.timeoutMs / 1000)}s 内没处理就按拒绝。可以在桌面客户端回答。`,
      ).catch((error) => logError("feishu", "could not send the approval fallback either", error));
    }
    log("feishu", "approval card sent", { cardId, callId: request.callId.slice(-12), tool: request.tool });
    activeLiveCards.get(request.conversationId)?.setStatus(`⏸️ 等待 ${config.feishu.ownerName} 确认（${request.tool}）…`);
    // The turn's card should say it stopped to ask, not just lose two minutes with no explanation.
    const askedAt = Date.now();
    const trailKey = String(request.conversationId);
    noteDecision(trailKey, { kind: "approval", text: `问你：${request.tool} — ${request.summary}` }, askedAt);
    return new Promise<ApprovalDecision>((resolve) => {
      // The registry owns the pending state and the timeout; this surface only says what its card
      // should look like once the decision lands, whoever made it. Keeping a second map here is
      // what let "still pending" be true in one place and false in the other.
      registerApproval({
        callId: request.callId,
        conversationId: request.conversationId,
        grantKey: request.grantKey,
        tool: request.tool,
        summary: request.summary,
        reason: request.reason,
        surfaceId: request.surfaceId,
        timeoutMs: request.timeoutMs,
        onSettled: (decision) => {
          activeLiveCards.get(request.conversationId)?.clearStatus();
          const approved = decision.kind === "approved";
          const by = decision.kind === "timeout" || decision.kind === "shutdown" ? decision.kind : decision.by;
          const pick = decision.kind === "approved" ? decision.pick : undefined;
          noteDecision(trailKey, {
            kind: "approval",
            text:
              decision.kind === "timeout"
                ? `超时未确认，${request.tool} 已拒绝 · 等了 ${elapsed(request.timeoutMs)}`
                : decision.kind === "shutdown"
                  ? `服务关闭，${request.tool} 的确认未完成`
                  : `你${approved ? "允许" : "拒绝"}了 ${request.tool}（${by === "client" ? "客户端" : "飞书"}）· 等了 ${elapsed(Date.now() - askedAt)}`,
          });
          if (cardId === undefined) return;
          const who: ApprovalOutcome["by"] =
            by === "client" ? "client" : by === "timeout" ? "timeout" : by === "shutdown" ? "shutdown" : "feishu";
          const outcome: ApprovalOutcome = {
            ok: approved,
            by: who,
            pick,
            waitedMs: who === "timeout" || who === "shutdown" ? request.timeoutMs : Date.now() - askedAt,
          };
          const verdict = approvalVerdict(enriched, outcome);
          // The card is frozen, not rewritten: the request it asked about, the answer that was
          // used, and four disabled buttons. A reader scrolling back still sees what was allowed.
          const frozenPayload = JSON.stringify(approvalCard(enriched, outcome));
          const frozenText = `${verdict.title}\n\n${request.tool} — ${request.reason}\n\n${verdict.line}`;
          void patchCardContent(cardId, frozenPayload, frozenText).catch((error) => {
            logError("feishu", "could not patch approval card, queuing outbox retry", error);
            if (target.startsWith("oc_")) {
              void holdForRetry(runtime.harness, context, {
                chatId: target,
                patchCardId: cardId,
                text: frozenPayload,
                meta: frozenText,
                plain: false,
              }).catch((inner) => logError("feishu", "could not queue approval patch retry", inner));
            }
          });
        },
        resolve: (decision: ApprovalDecision) => resolve(decision),
      });
    });
  });

  /**
   * The living half of a card a run is filling: the step trail, the clock in the subtitle, and the
   * patches that carry them. Both the message path and the continue button own one — the continue
   * button used to patch "继续中…" once and then sit blank for seven minutes, because the only
   * thing that knew how to draw progress was inlined in the other path.
   */

/** Cards with a continue already running, so a double tap cannot start two turns at once. */

  /**
   * The 「继续」 button under a card that did not finish. Submitted with no new user message, so it
   * replays the same context, and the answer lands in the card that asked for it: the turn reads as
   * one answer instead of a second card after the first.
   */
  /** Renders the answer via structured blocks when available so tool steps stay folded consistently. */

  /** The second button on every "do you want to open this chat" card: nothing happens, on purpose. */
  const ignoreButton: CardButton = { label: "忽略", value: { kind: "ignore" }, type: "default" };

  /**
   * Where a card for the owner goes. Their DM is learned from their first message; before that the
   * owner's open_id addresses the very same conversation, so a card is never silently dropped for
   * want of a chat id.
   */
  async function ownerDmTargetNow(): Promise<{ id: string; type: "chat_id" | "open_id" } | undefined> {
    const chat = await ownerChatId(runtime.harness, context).catch(() => undefined);
    return ownerDmTarget(chat, config.feishu.allowedSenderIds);
  }

  /**
   * Which chat a card that is still unanswered was about, keyed by the message that carries it.
   *
   * A submit button inside a form loses its own `value`, so a click on 「开通这个群」 arrives with
   * the note text and nothing else — this is what the handler reads the chat back from.
   */
  const pendingChatCards = new Map<string, string>();

  /**
   * The message that made us ask the owner for access, kept until the owner answers the card.
   *
   * Nothing else remembers it: a message into an unopened chat is dropped, and the person who
   * sent it used to have to @ us again after the chat was opened — which reads as the bot having
   * ignored the first ask. One slot per chat; see `src/pending-ask.ts` for the expiry.
   */
  const pendingAsks = createPendingAsks<IncomingMessage>();
  const feishuCardActions = createFeishuCardActions({ BOOT_ID, continuing, deliverAnswer, groupInstructions, handle, im, liveCard, patchCard, pendingAsks, pendingChatCards, pingDone, runtime, stopConversation, threadForChat, topicChats, turnContextLabel });
  const { renderAnswerBody, handleCardAction } = feishuCardActions;

  /**
   * Every question about access — open this chat, approve this write, someone you never met is
   * asking — goes to the owner's DM and nowhere else. In a group the same card would show its
   * members what is about to be deleted and who may use the bot, and none of them could answer it.
   * Returns the id of the card that went out, or undefined when nothing was sent: a caller that
   * stays silent when it was not does not lie to the group about a card nobody received.
   */
  async function sendOwnerCard(
    markdown: string,
    meta: string,
    buttons: CardButton[],
    memo?: CardExtras["memo"],
  ): Promise<string | undefined> {
    const target = await ownerDmTargetNow();
    if (target === undefined) {
      logError("feishu", "no owner DM to ask in", new Error("owner chat and owner open_id are both unknown"));
      return undefined;
    }
    try {
      const response = await im.message.create({
        params: { receive_id_type: target.type },
        data: {
          receive_id: target.id,
          msg_type: "interactive",
          content: JSON.stringify(card(markdown, meta, buttons, undefined, undefined, memo === undefined ? undefined : { memo })),
        },
      });
      const sentId = (response as { data?: { message_id?: unknown } } | undefined)?.data?.message_id;
      const messageId = typeof sentId === "string" ? sentId : "";
      // Only cards that ask about one chat need remembering, and only a form-ish click needs it.
      const chatId = buttons.map((button) => button.value["chatId"]).find((id) => typeof id === "string");
      if (messageId.length > 0 && typeof chatId === "string") {
        pendingChatCards.set(messageId, chatId);
        if (pendingChatCards.size > 64) pendingChatCards.delete(pendingChatCards.keys().next().value as string);
      }
      return messageId.length > 0 ? messageId : undefined;
    } catch (error) {
      logError("feishu", "could not send the owner a card", error);
      return undefined;
    }
  }

  /**
   * The bot was just added to a chat. Before this the gateway only counted the event, so the first
   * the owner heard of a new group was somebody's message sitting behind "发 /allow" — and the
   * owner had to be told about it in that group, in front of everyone. Ask in the DM instead, and
   * carry the three things a decision needs: which group, who added the bot, how many people.
   */
  async function handleBotAdded(data: BotAddedEvent): Promise<void> {
    const chatId = data.chat_id ?? "";
    // A p2p chat has no one to authorize; only groups are gated.
    if (!chatId.startsWith("oc_")) return;
    const access = await chatAccess(runtime.harness, context).catch(() => ({}) as Record<string, ChatLevel>);
    if (levelOf(chatId, access, config.feishu.allowedChatIds) !== "closed") {
      log("feishu", "added to a chat that is already open", { chatId });
      return;
    }
    const info = await chatInfo(chatId).catch(() => undefined);
    const operator = data.operator_id?.open_id ?? "";
    const inviter =
      operator.length === 0
        ? "（事件里没带，可能是在开放平台后台加的）"
        : senderLabel(await senderName(operator).catch(() => undefined), operator);
    const members = info?.members;
    const { markdown, meta, buttons, memo } = botAddedCard({
      chatId,
      ...(info?.name === undefined ? {} : { name: info.name }),
      ...(members === undefined ? {} : { members }),
      inviter,
      ownerName: config.feishu.ownerName,
    });
    const sent = await sendOwnerCard(markdown, meta, buttons, memo);
    log("feishu", "bot added to a chat", { chatId, informed: sent });
  }

  /**
   * Someone the bot has never met is talking to it. Silence would look like a broken bot, so
   * the owner gets one card with one button: open this chat to the people in it.
   */
  async function notifyOwnerOfStranger(
    event: IncomingMessage,
    message: NonNullable<IncomingMessage["message"]>,
    text: string,
  ): Promise<void> {
    const senderId = event.sender?.sender_id?.open_id ?? "?";
    // A stranger's open_id says nothing to the owner; the contact lookup already backs the
    // 「群成员 张三」 tags, so reuse it and keep the id alongside for copying.
    const senderLabelText = senderLabel(await senderName(senderId).catch(() => undefined), senderId);
    const where = message.chat_type === "p2p" ? "私聊" : "群聊";
    const headline = message.chat_type === "p2p" ? "有人私聊 bot" : "有未授权的群在 @ bot";
    const body = text.replace(/[\n`]/g, " ").slice(0, 200);
    const cardBody =
      `**${headline}**\n` +
      `- 来源：${where}\n` +
      `- 会话：\`${message.chat_id}\`\n` +
      `- 发送者：${senderLabelText}\n` +
      `- 内容：${body.length > 0 ? body : "（非文字消息）"}\n`;
    const buttons: CardButton[] = [
      { label: "开放此会话", value: { kind: "open-chat", chatId: message.chat_id ?? "" }, type: "primary" },
      ignoreButton,
    ];
    if (!(await sendOwnerCard(cardBody, "对方没有收到回复", buttons))) return;
    log("feishu", "stranger reported to owner", { chat: message.chat_id, chatType: message.chat_type });
    // Kept from here on: opening the chat answers this instead of waiting for a second @.
    pendingAsks.remember(message.chat_id ?? "", event, text);
    void record(runtime.harness, context, {
      kind: "report",
      who: senderId.slice(-6),
      chat: message.chat_id,
      detail: message.chat_type === "p2p" ? "p2p stranger" : "unopened group",
    });
  }

  /** Every step a shared group needs: remember it is open, and give its conversation the rules. */
  async function openGroup(chatId: string, instructions: string): Promise<void> {
    // One level replaces the old pair of lists: the chat is a group, which is also what the gate
    // and the memory isolation read.
    await setChatLevel(runtime.harness, context, chatId, "group");
    const conv = await runtime.conversationFor(chatId);
    await setIsolatedPolicy(runtime.harness, context, conv.id as unknown as number);
    await conv.configure({ instructions }, context);
    log("feishu", "group opened", { chatId });
  }

  /** Replies in a topic group belong inside the topic, whoever started it. */
  const threadFor = async (message: NonNullable<IncomingMessage["message"]>): Promise<boolean> =>
    wantsThread(message, await threadForChat(message.chat_id ?? ""));

  /** Parent messages already checked for "was this a reply to us", keyed by message id. */
  const quotedFromUs = new Map<string, boolean>();
  /**
   * A reply to one of our own messages is somebody talking to us; in a group that is how people
   * answer without re-typing an @. Only a real quote reply has a parent (in a topic the parent is
   * the topic root), so this stays a cheap check.
   */
  async function quoteIsOurs(parentId: string | undefined): Promise<boolean> {
    if (parentId === undefined) return false;
    const known = quotedFromUs.get(parentId);
    if (known !== undefined) return known;
    let ours = false;
    try {
      const response = await im.message.get({ path: { message_id: parentId } });
      const sender = response?.data?.items?.[0]?.sender as
        | { id?: string; open_bot_id?: string; sender_type?: string }
        | undefined;
      ours = writtenByApp(sender, config.feishu.appId, getBotOpenId());
    } catch {
      return false;
    }
    if (quotedFromUs.size > 200) quotedFromUs.clear();
    quotedFromUs.set(parentId, ours);
    return ours;
  }

  async function handle(event: IncomingMessage, options: { replay?: boolean } = {}): Promise<void> {
    const message = event.message;
    if (message?.message_id === undefined || message.chat_id === undefined) return;
    // First thing: the same message must never start two turns, however often it is delivered.
    // A replay is that one exception — it is the same message on purpose, run because the access
    // it was waiting for has just been granted.
    // The id is recorded in a document, not only in memory: the platform redelivers after a
    // reconnect, and a restart used to empty the in-memory set, so one message could start a
    // second turn. A guard that cannot be written must not drop a real message, so it fails open.
    if (options.replay !== true) {
      const first = await firstDelivery(runtime.harness, context, message.message_id).catch((error: unknown) => {
        logError("feishu", "could not record inbound message, answering anyway", error);
        return true;
      });
      if (!first) {
        console.log(`[feishu] duplicate delivery msg=${message.message_id}, ignored`);
        return;
      }
    }
    /** Command answers belong in the topic the command was typed in, not at the group's root. */
    const replyTargetId = message.message_id.startsWith("clarify:")
      ? (message.parent_id ?? message.message_id.slice("clarify:".length))
      : message.message_id;
    const say = async (text: string): Promise<void> =>
      replyText(replyTargetId, text, { thread: await threadFor(message) });
    const parsed = parseContent(message);
    const text = parsed.text;
    const owner = config.feishu.allowedSenderIds;
    const senderId = event.sender?.sender_id?.open_id ?? "";
    // The bridge refuses to start without an owner, so an empty list here means nobody is one.
    const isOwner = owner.length > 0 && owner.includes(senderId);
    const access = await chatAccess(runtime.harness, context).catch(() => ({}) as Record<string, ChatLevel>);
    const level = levelOf(message.chat_id, access, config.feishu.allowedChatIds);
    // A group's own name belongs in the rail; the event never carries it, so ask once.
    if (level !== "closed" && message.chat_id.startsWith("oc_")) {
      // Awaited: whether this is a topic group decides where the answer goes, and the lookup is
      // cached after the chat's first message.
      await rememberChatInfo(message.chat_id).catch(() => {});
    }
    const isGroupChat = level === "group";
    let reason = rejectionReason(event, parsed, level, isOwner);
    // Quoting our answer is a person addressing us, in a group too — no second @ needed.
    if (reason === "group-message-without-mention" && (await quoteIsOurs(message.parent_id))) {
      reason = undefined;
    }
    // Where to send "someone is asking" — the stranger's chat cannot be the address. The owner's
    // own DM is level owner from its first message, so a card always has somewhere to go.
    if (isOwner && message.chat_type === "p2p") {
      void rememberOwnerChat(runtime.harness, context, message.chat_id).catch(() => {});
      if (level !== "owner") {
        void setChatLevel(runtime.harness, context, message.chat_id, "owner").catch(() => {});
      }
    }
    // A chat the bot has never been opened in gets one card to the owner, with one button — but
    // only when the stranger is talking to us. A closed group keeps talking to its own members and
    // to other bots, and forwarding that reads as if we had been asked and stayed silent.
    if (level === "closed" && !isOwner && addressedToUs(message.chat_type, message.mentions)) {
      await notifyOwnerOfStranger(event, message, text);
    }
    const ownerName = config.feishu.ownerName;
    // A chat pinned to the owner: the sender is told nothing in the group, which would read as the
    // bot taking sides; the owner hears it in the DM, where the decision actually belongs.
    if (reason === "owner-only") {
      const senderId = event.sender?.sender_id?.open_id ?? "";
      const who = senderLabel(await senderName(senderId).catch(() => undefined), senderId);
      const asked = await sendOwnerCard(
        `**有人在你专属的会话里 @ 我**\n- 会话：\`${message.chat_id}\`\n- 发送者：${who}\n- 内容：${text.replace(/[\n`]/g, " ").slice(0, 200) || "（非文字消息）"}\n\n现在这个会话只对你开放，所以我没有回答他。`,
        "对方没有收到回复",
        [{ label: "开放给所有人", value: { kind: "open-chat", chatId: message.chat_id ?? "" }, type: "primary" }, ignoreButton],
      ).catch(() => false);
      if (asked) pendingAsks.remember(message.chat_id ?? "", event, text);
    }

    // Self-service onboarding: the owner authorizes a new group from the group. A group is
    // shared, so /allow opens it in one step — its members then need no per-person card, and
    if (await runEarlyCommands({ groupInstructions, isOwner, message: message as NonNullable<IncomingMessage["message"]> & { message_id: string; chat_id: string }, openGroup, ownerName, runtime, sendHeld, sendText, text })) return;
    // none of them sees the owner's memory.
    if (isGroupChat && !isOwner) {
      log("feishu", "member turn", { chatId: message.chat_id, sender: senderId.slice(-6) });
    }
    if (reason === "chat-not-allowed" && isOwner) {
      // Log the text: if /allow did not match, seeing what arrived is the whole diagnosis.
      console.log(
        `[feishu] unknown chat ${message.chat_id}, asking owner to authorize text=${JSON.stringify(text.slice(0, 40))} type=${message.message_type}`,
      );
      // The owner asked in a group that is not open yet. Asking back in the same group would show
      // everybody the authorization flow and the internal chat id, so the question goes to the DM.
      const info = await chatInfo(message.chat_id).catch(() => undefined);
      const asked = await sendOwnerCard(
        `**这个群还没开通**\n- 群名：${info?.name ?? "（读不到）"}\n- 群号：\`${message.chat_id}\`\n- 你刚才的话：${text.replace(/[\n`]/g, " ").slice(0, 200) || "（非文字消息）"}\n\n点「开通本群」就等于以前在这里发 /allow。`,
        "你这条消息我没有处理",
        [{ label: "开通本群", value: { kind: "open-chat", chatId: message.chat_id }, type: "primary" }, ignoreButton],
        GROUP_MEMO_INPUT,
      ).catch(() => false);
      if (asked) pendingAsks.remember(message.chat_id, event, text);
      return;
    }
    const summary = `chat=${message.chat_id} chat_type=${message.chat_type ?? "?"} sender=${
      event.sender?.sender_id?.open_id ?? "?"
    }`;
    if (reason !== undefined) {
      log("feishu", `ignored (${reason})`, summary);
      return;
    }
    console.log(
      `[feishu] accepted ${summary} msg=${message.message_id} type=${message.message_type} images=${
        parsed.imageKeys.length
      } thread=${message.thread_id ?? "-"} root=${message.root_id ?? "-"} parent=${message.parent_id ?? "-"} text=${JSON.stringify(
        text.slice(0, 60),
      )}`,
    );
    // Replying in chat is also an answer to the last clarify card: freeze its buttons so a later tap
    // cannot submit a second, conflicting choice. Synthetic clarify replies settle the card themselves.
    if (!message.message_id.startsWith("clarify:")) {
      const pendingClarify = takePendingClarify(message.chat_id);
      if (pendingClarify !== undefined) {
        const frozen = settledClarifyCard(pendingClarify.question, pendingClarify.options, text.trim());
        void patchCardContent(pendingClarify.cardId, JSON.stringify(frozen), `已回复：${text.trim()}`).catch(
          (error: unknown) => logError("feishu", "could not freeze answered clarify card", error),
        );
      }
    }
    const chatId = message.chat_id;
    const startedAt = Date.now();
    // Quoting a message is how alex asks a follow-up; it is not a request for a new branch.
    // Forking on `parent_id`/`root_id` scattered one chat across dozens of conversations, each
    // looking empty from the client. Only a real Feishu topic (thread_id) starts a new one.
    const threadKey =
      message.thread_id !== undefined && message.thread_id !== message.message_id
        ? message.thread_id
        : undefined;
    const parentMessageId = message.parent_id ?? message.root_id;
    // The message that opens a topic names it, so the rail reads like the question.
    const title = topicTitle(text);
    const conversation =
      threadKey === undefined
        ? await runtime.conversationFor(chatId)
        : await runtime.conversationForThread(chatId, {
            threadKey,
            parentMessageId,
            title: title.length === 0 ? undefined : title,
          });
    // A conversation remembers the turn limit it was created with, so a raised default never
    // reached the chats that already exist. This is a Feishu-driven conversation, its limit is
    // the global one, not a subagent role's.
    await conversation
      .configure({ maxTurns: config.maxTurns }, context)
      .catch((error: unknown) => logError("feishu", "could not set the turn limit", error));
    // Commands must survive a mention that could not be resolved to the bot: "@agent /stop"
    if (await runCommands({ text, HELP, buildUserContent, chatId, conversation, event, isOwner, mentionFor, message: message as NonNullable<IncomingMessage["message"]> & { message_id: string; chat_id: string }, ownerName, parsed, replyCard, runtime, say, sendText, senderId, stopConversation, threadFor, threadKey })) return;
    // and a leftover "@ /stop" both have to reach the /stop branch.

    const budget = await runtime.budget(chatId);
    if (!budget.allowed) {
      await sendText(
        chatId,
        `今日额度已用完（$${budget.spentToday.toFixed(2)} / $${budget.limit.toFixed(2)}）。明天自动重置，或调大 AGENT_DAILY_BUDGET_USD。`,
      );
      return;
    }

    // Feishu redelivers an event whose ack was lost (a long-connection reconnection, a restart),
    // and a replay carries the original message id. That message already has its transcript entry,
    // so the turn is over: without this check the replay finds the finished submission, settles in
    // a second, and posts the old answer again as a brand-new card.
    if ((await lookupMessage(runtime.harness, context, message.message_id).catch(() => undefined)) !== undefined) {
      log("feishu", "duplicate event ignored", { chatId, messageId: message.message_id });
      return;
    }

    // One thought split over two messages is one turn (see collectBurst).
    const burst = await collectBurst(conversation.id as unknown as number, { message, parsed, senderId, isOwner });
    if (burst === undefined) return;

    log("feishu", "turn start", { chatId, conversationId: conversation.id, type: message.message_type, batched: burst.length });
    const replyOptions = { thread: await threadFor(message), mention: mentionFor(event, message) };
    const rawPrompt = (burst.length === 1 ? parsed.text : burst.map((entry) => entry.parsed.text).join(" / ")).trim();
    const convId = conversation.id as unknown as number;
    const contextLabel = await turnContextLabel(convId, chatId).catch(() => undefined);
    const opening =
      parsed.audioKey !== undefined
        ? "🎧 听语音…"
        : parsed.imageKeys.length > 0
          ? "🖼️ 看图…"
          : "🤔 收到，处理中…";
    // A throw here used to skip the branch below entirely: the turn went to `handler failed` and the
    // user heard nothing at all. Returning undefined routes it to the notice that says so.
    const cardId = await replyCard(
      replyTargetId,
      opening,
      undefined,
      // The card carries its status from the first frame, so it never starts as a bare message and
      // then grows a header when it settles.
      {
        ...replyOptions,
        header: {
          ...WORKING_HEADER,
          title: `${CARD_BRAND} · 处理中`,
          ...(contextLabel === undefined ? {} : { subtitle: contextLabel }),
          tags: [{ text: "准备中", color: "blue" }],
        },
        ...(rawPrompt.length > 0 ? { extras: { prompt: rawPrompt } } : {}),
      },
    ).catch((error: unknown) => {
      logError("feishu", "could not create the reply card", error);
      return undefined;
    });
    if (cardId === undefined) {
      log("feishu", "reply card creation failed, asked the user to resend");
      // Silence used to be the answer here. With a burst, silence now covers the other messages
      // folded into this turn as well, and nobody can tell a lost message from a slow one.
      await replyText(
        replyTargetId,
        `卡片没建成功，这条${burst.length > 1 ? `（和后面 ${burst.length - 1} 条）` : ""}没跑，再发一次试试。`,
        { thread: await threadFor(message) },
      ).catch(() => {});
      return;
    }
    log("feishu", "card created", cardId);
    const requestId = `feishu:${message.message_id}`;
    await markCardPending(runtime.harness, context, requestId, {
      cardId,
      chatId,
      conversationId: conversation.id as unknown as number,
      messageId: replyTargetId,
      thread: await threadFor(message),
      chatType: message.chat_type,
    }).catch((error) =>
      logError("feishu", "could not record pending card", error),
    );

    // If the run stalls (provider hang, restart mid-run), say so instead of spinning forever.
    const card = liveCard(conversation, cardId, rawPrompt, startedAt, contextLabel);
    card.stall(300_000);

    // The card's own life, as one value instead of a flag per concern: only a live card may be
    // patched, and settling is a transition rather than "set finished, then remember to check it in
    // every callback that can still fire". A late watcher or heartbeat therefore cannot put
    // "思考中…" back on a finished card, and a new patch site cannot forget the rule.
    const slot = enqueueTurn(conversation.id as unknown as number);
    try {
    if (slot.queued) {
      // `pi.live` describes one run per conversation — whatever is running now. A card that starts
      // watching while its own turn is still in line therefore renders the *previous* turn's steps,
      // and two cards show the same work. A queued card only says it is in line; it starts watching
      // when its own turn starts.
      card.setStatus(`⏸️ 排队中 · 上一条还在跑`);
      await slot.wait;
      if (slot.cancelled()) {
        // Stopped lands on the message it was pressed for. This one never ran, so there is nothing
        // to recover: the card says so and the turn does not touch the conversation.
        log("feishu", "queued turn cancelled", { chatId, requestId });
        // Released before painting: the card patch can fail, and a lost patch must not leave every
        // later message in this chat waiting forever.
        slot.done();
        await card.finish();
        await clearCardPending(runtime.harness, context, requestId).catch(() => {});
        await deliverAnswer(
          chatId,
          cardId,
          "这条排队时被撤掉了，前面那轮继续跑。要它的话，再发一次。",
          "🗑️ 撤销",
          undefined,
          { template: "grey", title: "🗑️ 已撤销" },
        );
        return;
      }
      card.clearStatus();
    }

    // Group permissions are set only now that this turn owns the conversation: applying them when
    // the message arrived let a later owner message rewrite instructions mid-run for a member turn.
    // Any non-owner message in the burst downgrades the whole turn to member (least privilege).
    const turnIsOwner = burst.every((entry) => entry.isOwner !== false) && isOwner;
    if (isGroupChat) {
      // A group is shared, so its memory is its own for the whole conversation; who is asking
      // only changes the audit label now, not the tool surface. Reapplying it every turn also
      // replaces the old "heal an opened chat" step: nothing can go stale.
      const topic = await chatTopicOf(runtime.harness, context, conversation.id as unknown as number).catch(
        () => undefined,
      );
      await setIsolatedPolicy(runtime.harness, context, conversation.id as unknown as number).catch(() => {});
      if (threadKey !== undefined) {
        const homeId = (await runtime.conversationFor(chatId)).id as unknown as number;
        const topicId = conversation.id as unknown as number;
        if (homeId !== topicId) {
          await setMemoryFrom(runtime.harness, context, topicId, homeId).catch((error: unknown) =>
            logError("feishu", "could not share the group's memory with this topic", error),
          );
        }
      }
      await conversation
        .configure({ compaction: { reserveTokens: 8_192 } }, context)
        .catch((error: unknown) => logError("feishu", "could not set group compaction", error));
      await conversation
        .configure({ instructions: groupInstructions(topic, turnIsOwner ? "owner" : "member") }, context)
        .catch((error: unknown) => logError("feishu", "could not set group instructions", error));
      await setChatTurn(runtime.harness, context, conversation.id as unknown as number, turnIsOwner ? "owner" : "member").catch(
        (error: unknown) => logError("feishu", "could not mark the turn", error),
      );
    }

    } catch (error) {
      slot.done();
      throw error;
    }

    // The two marks on the message this turn answers: 👀 while it runs, ✅ once it lands. Declared
    // outside the try so the finally can settle them on every exit, including a throw.
    let answered = false;
    let ownsPending = true;
    let reactionId: string | undefined;

    try {
      reactionId = await markWorking(replyTargetId);
      // Written down before the turn can die: the mark has to come off the message even when this
      // process never reaches its own finally. Recovery reads it from the same card record.
      if (reactionId !== undefined) {
        await attachReaction(runtime.harness, context, requestId, reactionId).catch((error) =>
          logError("feishu", "could not record the mark", error),
        );
      }
      const contents: UserContent[] = [];
      for (const entry of burst) {
        const entryOwner = owner.includes(entry.senderId);
        const speaker =
          entry.message.chat_type === "p2p"
            ? undefined
            : speakerTag(entryOwner, entry.senderId, entryOwner ? undefined : await senderName(entry.senderId).catch(() => undefined));
        contents.push(await buildUserContent(entry.message, entry.parsed, speaker));
      }
      const userContent = mergeUserContent(contents);
      // Marked before the turn's first write, so the finished card can name what this turn changed
      // and not the uncommitted mess that was already in the tree when it started.
      const turnAgent = await conversation.agent(context).catch(() => undefined);
      const workDir = turnAgent?.cwd ?? config.workspace;
      const treeMark = await markTree(workDir).catch(() => undefined);
      turnStarted(conversation.id as unknown as number);
      const submission = await conversation.submit(
        { type: "input", content: userContent, requestId },
        context,
      );
      await attachSubmission(runtime.harness, context, requestId, submission.id as unknown as number).catch(
        (error) => logError("feishu", "could not attach submission", error),
      );
      log("feishu", "submitted", requestId);
      // Started here, not at card creation: the first snapshot a card sees must belong to its own
      // submission, otherwise a restart-recovered run leaves its steps on the next card.
      await card.start();
      let settled = await submission.wait(context);
      const firstEntry = settled.entry;
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      log("feishu", "settled", { status: settled.status, reason: settled.reason ?? null, seconds });
      // A turn that hit the step limit is continued before the card freezes and decisions are
      // drained, so the continuation stays on the same card and its submission is recorded for
      // recovery. Only one automatic continuation: a second limit is reported to the owner.
      let autoContinued = false;
      if (settled.reason === "turn_limit") {
        log("feishu", "turn limit reached, continuing once", { chatId });
        const continued = await conversation
          .submit({ type: "continue", requestId: `continue:${message.message_id}:${startedAt}` }, context)
          .catch((error: unknown) => {
            logError("feishu", "could not continue after the turn limit", error);
            return undefined;
          });
        if (continued !== undefined) {
          await attachSubmission(runtime.harness, context, requestId, continued.id as unknown as number).catch(
            (error) => logError("feishu", "could not attach continued submission", error),
          );
          const rest = await continued.wait(context).catch(() => undefined);
          if (rest !== undefined) {
            settled = rest;
            autoContinued = true;
          }
        }
      }
      const answerEntry = autoContinued ? firstEntry : settled.entry;
      // Read once, on every path: the trail belongs to this turn, and leaving it behind would make
      // the next turn's card claim a decision it never made.
      const decisions = takeDecisions(String(conversation.id));
      // A verdict the model filed during the turn: the card repeats it rather than guessing.
      const claim = takeDone(String(conversation.id));
      // Clickable clarification options for this turn's answer card, if the model asked one.
      const clarify = takeClarify(String(conversation.id));
      if (claim !== undefined) {
        decisions.push({
          at: claim.at,
          kind: "stop",
          text: `声明：${claim.met ? "目标达成" : "目标未达成"} — ${claim.why}`,
        });
      }
      if (settled.reason !== undefined) {
        decisions.push({ at: Date.now(), kind: "stop", text: `结束：${settled.reason}` });
      }
      // The card keeps the verdict in memory; the ring keeps it for `/digest`. A turn the system
      // ended has no claim, and still has to appear in the morning — as a shortfall, not a silence.
      const turnSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
      if (claim !== undefined) {
        await recordVerdict(runtime.harness, context, {
          chat: chatId,
          met: claim.met,
          why: claim.why,
          seconds: turnSeconds,
          ...(settled.reason === undefined ? {} : { reason: settled.reason }),
        });
      } else if (settled.reason !== undefined) {
        await recordVerdict(runtime.harness, context, {
          chat: chatId,
          met: false,
          why: "",
          seconds: turnSeconds,
          reason: settled.reason,
        });
      }

      // Take the card before the first answer write, so a recovery in another boot cannot post
      // the same answer twice. The claim is durable and cleared in the finally below.
      const claimed = await claimForDelivery(runtime.harness, context, requestId, BOOT_ID).catch((error) => {
        logError("feishu", "could not claim card for delivery", error);
        return undefined;
      });
      if (claimed !== undefined && !claimed.claimed) {
        ownsPending = false;
        log("feishu", "card delivery already claimed", { requestId, found: claimed.found });
        return;
      }
      if (claimed === undefined) {
        log("feishu", "could not claim card for delivery", { requestId });
        return;
      }
      // Freeze live output first, then write the answer.
      await card.finish();
      // The ping is the only notification Feishu gives: a card patch is silent, and "✅ 答完了 ·
      // 62s" tells a locked phone that something finished. It used to carry the head of the answer
      // too, which in a group read as the same answer twice — and the head is the first line, so
      // "我这边的情况如下：" was all it ever said. A group's root message is a broadcast, not
      // somebody waiting, so it stays silent; a topic thread pings even inside a group.
      const pings =
        shouldPingDone(config.feishu.donePingSeconds, turnSeconds * 1000) &&
        (replyOptions.thread === true || message.chat_type !== "group");
      const ping = async (text: string): Promise<void> => {
        if (!pings) return;
        await pingDone(chatId, replyTargetId, text, { thread: replyOptions.thread === true });
      };
      const modelInfo = await turnModelInfo(turnAgent);
      const subtitle = (await turnContextLabel(convId, chatId, workDir).catch(() => undefined)) ?? contextLabel;
      const customModelTags: CardHeaderTag[] | undefined =
        modelInfo.customTag === undefined ? undefined : [{ text: modelInfo.customTag, color: "indigo" }];
      const promptExtra: Partial<CardExtras> = rawPrompt.length > 0 ? { prompt: rawPrompt } : {};
      // One builder for all four exits. The failure paths used to hand over a card with a reason
      // and nothing to look at, exactly when "which step broke, and what did it print" is the
      // question the owner is about to ask.
      const turnPanel = async (spentUsd: number): Promise<Omit<TurnDetails, "at"> | undefined> => {
        if (answerEntry === undefined) return undefined;
        const taken = await runtime
          .turnSteps(conversation, answerEntry as unknown as number, settled.answer as unknown as number)
          .catch(() => []);
        if (taken.length === 0 && decisions.length === 0) return undefined;
        return {
          steps: taken,
          seconds: turnSeconds,
          costUsd: spentUsd,
          decisions,
          ...(rawPrompt.length > 0 ? { prompt: rawPrompt } : {}),
          model: modelInfo.label,
        };
      };
      if (answerEntry !== undefined) {
        // Remember where this message landed so a later reply can fork at it. The card is
        // indexed too: people reply to the answer, not to their own question, and a thread
        // rooted at the answer is what has to become its own conversation.
        const entryId = answerEntry as unknown as number;
        await runtime
          .recordMessage(message.message_id, conversation, entryId)
          .catch((error) => logError("feishu", "could not index message", error));
        await runtime
          .recordMessage(cardId, conversation, entryId)
          .catch((error) => logError("feishu", "could not index answer card", error));
      }

      if (settled.status === "done" && settled.answer !== undefined) {
        const answer = await runtime.answerText(conversation, settled.answer, answerEntry);
        log("feishu", "answer read", { chars: answer.length });
        const after = await runtime.budget(chatId).catch(() => undefined);
        const cost = after === undefined ? 0 : Math.max(0, after.spentToday - budget.spentToday);
        const touched = treeMark === undefined ? [] : await touchedSince(workDir, treeMark).catch(() => []);
        // One line under the card, and only when it has something to say: what changed on disk.
        // "12 个工具" and "$0.31" were readable but not actionable, and the ping under the card
        // already says how long the turn took.
        const meta = touchedLine(touched);
        // The steps are always recorded (the client reads them) and now ride along in the answer
        // card as a folded panel, so a group sees the work too and nothing has to be pressed.
        const steps = await turnPanel(cost);
        if (steps !== undefined) {
          await saveTurnDetails(runtime.harness, context, message.message_id, steps).catch((error) =>
            logError("feishu", "could not save turn details", error),
          );
        }
        const blocks = await runtime
          .answerBlocks(conversation, settled.answer, answerEntry)
          .catch(() => [] as AnswerBlock[]);
        const text = blocks.length > 0 ? composeAnswer(blocks) : answer || "（模型没有返回文本）";
        const replyCtx = { replyTo: replyTargetId, thread: replyOptions.thread === true };
        // A clarification is the card's question, so it gets its own blue header and the option buttons.
        const clarifying = clarify !== undefined && claim === undefined;
        if (clarifying && clarify !== undefined) {
          rememberClarifyCard(cardId, {
            chatId,
            question: clarify.question,
            options: clarify.options,
            messageId: replyTargetId,
            ...(message.thread_id === undefined ? {} : { threadId: message.thread_id }),
            ...(message.chat_type === undefined ? {} : { chatType: message.chat_type }),
            thread: replyOptions.thread === true,
          });
        }
        const baseHeader = clarifying
          ? { template: "blue" as const, title: "需要确认" }
          : claim === undefined
            ? { template: "green" as const, title: autoContinued ? "✅ 已完成（续跑一次）" : "✅ 已完成" }
            : doneVerdict(claim);
        const failedClaim = claim?.met === false;
        await deliverAnswer(
          chatId,
          cardId,
          text,
          meta,
          clarifying && clarify !== undefined
            ? clarifyButtons(chatId, clarify.options, {
                ...replyCtx,
                threadId: message.thread_id,
                chatType: message.chat_type,
                question: clarify.question,
              })
            : undefined,
          verdictHeader(baseHeader, {
            subtitle,
            elapsedMs: turnSeconds * 1000,
            icon: clarifying
              ? { token: "info_outlined", color: "blue" }
              : { token: failedClaim ? "warning_outlined" : "yes_outlined", color: failedClaim ? "orange" : "green" },
            extraTags: customModelTags,
          }),
          steps,
          replyCtx,
          { callout: clarifying ? "blue-50" : failedClaim ? "orange-50" : "green-50", ...promptExtra, ...(clarifying ? { freeInput: CLARIFY_INPUT } : {}) },
        );
        answered = true;
        await ping(autoContinued ? `✅ 答完了（自动续跑一次） · ${turnSeconds}s` : `✅ 答完了 · ${turnSeconds}s`);
        // A conversation this long makes every step cost about a minute, and the tokens still fit the
        // window, so threshold compaction never fires. Compact on message count instead, after the
        // answer is out, so the user is not left waiting for the next turn to be slow.
        // A turn that asked for a page turn gets one now, while the answer is already out: the next
        // message lands on the new page, whose context is the note and nothing else. That page has
        // nothing to compact, so the count check below only runs when no page turned.
        const convId = conversation.id as unknown as number;
        const turned = await runtime.turnPage(convId).catch((error: unknown) => {
          logError("handoff", "could not turn the page", error);
          return undefined;
        });
        if (turned !== undefined) {
          await sendNotice(chatId, `📄 翻页了：接着在会话 #${String(turned)} 上做，交接笔记已带过去。`).catch(
            (error: unknown) => logError("handoff", "could not announce the page turn", error),
          );
        } else {
          const carried = lastRequestMessages(convId);
          const carriedTokens = lastRequestTokens(convId);
          if (carriedTokens > COMPACT_ABOVE_TOKENS || carried > COMPACT_AFTER_MESSAGES) {
            log("feishu", "conversation too long, compacting", { chatId, messages: carried, tokens: carriedTokens });
            await conversation.compact(undefined, context).catch((error: unknown) =>
              logError("feishu", "could not compact a long conversation", error),
            );
          }
        }
      } else if (settled.reason === "turn_limit") {
        const spent = await runtime.budget(chatId).catch(() => undefined);
        await deliverAnswer(
          chatId,
          cardId,
          `续跑一次仍没收尾（活比较大，不是出错）。\n\n进度都在，点「继续」接着做。`,
          "",
          continueButton(message.message_id),
          verdictHeader({ template: "orange", title: `到了 ${config.maxTurns} 步上限` }, {
            subtitle,
            elapsedMs: turnSeconds * 1000,
            icon: { token: "warning_outlined", color: "orange" },
            extraTags: customModelTags,
          }),
          await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
          undefined,
          { callout: "orange-50", ...promptExtra },
        );
        await ping(`⏸️ 这轮到了 ${config.maxTurns} 步上限，续跑后仍未收尾 · ${turnSeconds}s`);
      } else if (settled.reason === "aborted") {
        // A turn the owner stopped is not a turn that broke. Same grey card — the work did not
        // finish — but it should read as the stop working, not as a fault.
        const spent = await runtime.budget(chatId).catch(() => undefined);
        await deliverAnswer(
          chatId,
          cardId,
          "已经停在这里了。进度都在，点「继续」接着做。",
          "",
          continueButton(message.message_id),
          verdictHeader({ template: "grey", title: "已中断" }, {
            subtitle,
            elapsedMs: turnSeconds * 1000,
            icon: { token: "time_outlined", color: "neutral" },
            tagColor: "neutral",
            extraTags: customModelTags,
          }),
          await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
          undefined,
          { callout: "grey-50", ...promptExtra },
        );
        await ping(`⏹️ 已中断 · ${turnSeconds}s`);
      } else {
        // The header says only that the run did not finish; the body says where it stopped, in
        // words. The enum used to sit in the title (`⚠️ 这次没答出来 · turn_limit`), which read as
        // a stack trace on a phone.
        const reason = settled.reason ?? "unanswered";
        // `unanswered` covers a quota that ran out, a provider at capacity and a dropped connection;
        // only one of them is worth clicking 「继续」 for. The provider's own error is still in the last
        // assistant entry, so say which of the five it was instead of the one word.
        if (reason === "unanswered") forgetWait(conversation.id as unknown as number);
        const why =
          reason === "unanswered"
            ? await failureLineOf(runtime.harness, conversation.id as unknown as number, context).catch(() => undefined)
            : undefined;
        const text = settled.detail === undefined ? "" : `${String(settled.detail)}\n\n`;
        const spent = await runtime.budget(chatId).catch(() => undefined);
        await deliverAnswer(
          chatId,
          cardId,
          `${text}${why ?? `卡在：${stopReason(reason)}。进度都在，点「继续」接着做。`}`,
          "",
          continueButton(message.message_id),
          verdictHeader({ template: "grey", title: "这轮没跑完" }, {
            subtitle,
            elapsedMs: turnSeconds * 1000,
            icon: { token: "warning_outlined", color: "neutral" },
            tagColor: "neutral",
            extraTags: customModelTags,
          }),
          await turnPanel(spent === undefined ? 0 : Math.max(0, spent.spentToday - budget.spentToday)),
          undefined,
          { callout: "grey-50", ...promptExtra },
        );
        await ping(`⚠️ 这轮没跑完（${stopReason(reason)}）· ${turnSeconds}s`);
      }
    } catch (error) {
      logError("feishu", "turn failed", error);
      await deliverAnswer(
        chatId,
        cardId,
        `原因：${(error as Error).message}\n\n进度都在，点「继续」接着做。`,
        "",
        continueButton(message.message_id),
        verdictHeader({ template: "red", title: "出错了" }, {
          subtitle: contextLabel,
          icon: { token: "warning_outlined", color: "red" },
        }),
        undefined,
        undefined,
        { callout: "red-50", ...(rawPrompt.length > 0 ? { prompt: rawPrompt } : {}) },
      );
    } finally {
      slot.done();
      await card.finish();
      if (ownsPending) await clearCardPending(runtime.harness, context, requestId).catch(() => {});
      if (reactionId !== undefined) await settleMark(replyTargetId, reactionId, answered);
      turnEnded(conversation.id as unknown as number);
    }
  }

/** Once-per-TTL chat metadata lookup; failures stay uncached so the next message retries. */
function rememberChatInfo(chatId: string): Promise<void> {
  return chatInfoCache.remember(chatId);
}

/** Feishu's own name for a chat, and whose it is. */
async function chatInfo(
  chatId: string,
): Promise<{ name?: string; owner?: string; members?: number; topic?: boolean; chatType?: "p2p" | "group" } | undefined> {
  const response = await client
    .request({ method: "GET", url: `/open-apis/im/v1/chats/${chatId}` })
    .catch((error: unknown) => {
      logError("feishu", "could not read the chat info", error);
      return undefined;
    });
  const data = (
    response as {
      data?: { name?: string; owner_id?: string; user_count?: number; chat_mode?: string; group_message_type?: string };
    }
  )?.data;
  if (data === undefined) return undefined;
  return {
    ...(data.name === undefined || data.name.length === 0 ? {} : { name: data.name }),
    ...(data.owner_id === undefined ? {} : { owner: data.owner_id }),
    ...(typeof data.user_count === "number" ? { members: data.user_count } : {}),
    // A topic group: `group_message_type` is "thread", and every message is its own topic, so an
    // inline answer would start a new topic instead of continuing the conversation.
    ...(data.group_message_type === "thread" || data.chat_mode === "topic" ? { topic: true } : {}),
    // p2p or group, so the rail can file a chat under 私聊 or 群聊 without opening it.
    ...(data.chat_mode === "p2p" ? { chatType: "p2p" as const } : {}),
    ...(data.chat_mode === "group" || data.chat_mode === "topic" ? { chatType: "group" as const } : {}),
  };
}

  /** One quoted message by id; undefined when it cannot be read (deleted, no scope, gone). */
  /** "unsupported" is retried after a TTL in case the app's scopes are fixed later. */
  const threadRead = createThreadReadGuard(THREAD_UNSUPPORTED_TTL_MS);
  /** Newest create_time we have already shown the model, per thread, so a turn does not re-send them. */
  const threadSeen = new Map<string, number>();

  /**
   * What was said in this topic since we last looked. Cursor is in memory: after a restart the last
   * few lines ride along once more, which beats losing a topic's context to a redeploy.
   */
  async function readThreadDigest(
    message: NonNullable<IncomingMessage["message"]>,
  ): Promise<string> {
    const threadId = message.thread_id ?? "";
    if (threadId.length === 0) return "";
    if (threadRead.blocked()) return "";
    // Not one of the five operations the gateway owns: this is a read-only history page for the
    // digest, and it stays on the SDK even in gateway mode.
    const response = await client.im.message
      .list({
        params: {
          container_id_type: "thread",
          container_id: threadId,
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
          with_sender_name: true,
        },
      })
      .catch((error: unknown) => {
        // Reading a group's messages needs its own scope; without it every turn would log the same
        // failure, so say it once and stop asking.
        if (JSON.stringify(error).includes("im:message.group_msg")) {
          threadRead.markUnsupported();
          log("feishu", "cannot read topic history: the app is missing the im:message.group_msg scope", {});
        } else {
          logError("feishu", "could not read the topic", error);
        }
        return undefined;
      });
    const items = response?.data?.items ?? [];
    if (items.length === 0) return "";
    let newest = threadSeen.get(threadId) ?? 0;
    for (const item of items) newest = Math.max(newest, Number(item?.create_time ?? 0));
    const seen = threadSeen.get(threadId) ?? 0;
    threadSeen.set(threadId, newest);
    if (threadSeen.size > 64) threadSeen.delete(threadSeen.keys().next().value as string);
    // create_time is a millisecond epoch string; take what is newer than the last look.
    const fresh = items.filter((item) => Number(item?.create_time ?? 0) > seen);
    const digest = threadDigest(fresh, { current: message.message_id ?? "" });
    if (digest.length > 0) {
      log("feishu", "topic context attached", { lines: items.filter((item) => Number(item?.create_time ?? 0) > seen).length });
    }
    return digest;
  }

  async function readQuoted(parentId: string): Promise<Quoted | undefined> {
    const hit = quotedCache.get(parentId);
    if (hit !== undefined && Date.now() - hit.at < QUOTED_TTL_MS) return hit.value;
    // `im` goes through feishu-gw, which answers with the sender only — no type, no body — so every
    // quote used to arrive as "（没有可读的文字）". Message history is the one call the SDK keeps.
    const response = await client.im.message
      .get({ path: { message_id: parentId } })
      .catch((error: unknown) => {
        logError("feishu", "could not read the quoted message", error);
        return undefined;
      });
    const item = response?.data?.items?.[0];
    // Our own cards read back as a placeholder, so the text we sent is the copy that counts.
    const stored = await sentCardText(runtime.harness, context, parentId);
    const value: Quoted | undefined =
      item !== undefined && item.deleted === true
        ? undefined
        : item === undefined && stored === undefined
          ? undefined
          : {
              who:
                stored !== undefined || item?.sender?.sender_type === "app"
                  ? "bot"
                  : ((await senderName(String(item?.sender?.id ?? "")).catch(() => undefined)) ??
                    `ou_${String(item?.sender?.id ?? "?").slice(-6)}`),
              text:
                stored !== undefined
                  ? stored.slice(0, 1_200)
                  : quoteText(
                      item?.msg_type ?? "",
                      item?.body?.content ?? "",
                      // The API's mentions carry the open_id as a string; ours carry it one level down.
                      (item?.mentions ?? []).map((mention: { key?: string; name?: string; id?: string }) => ({
                        key: mention.key,
                        name: mention.name,
                        id: { open_id: mention.id },
                      })),
                    ),
            };
    quotedCache.set(parentId, { at: Date.now(), value });
    if (quotedCache.size > QUOTED_CACHE_MAX) {
      const oldest = quotedCache.keys().next().value;
      if (oldest !== undefined) quotedCache.delete(oldest);
    }
    return value;
  }

  async function buildUserContent(
    message: NonNullable<IncomingMessage["message"]>,
    parsed: ParsedContent,
    speaker?: string,
  ): Promise<UserContent> {
    /** Who is talking, on its own line, so a long turn does not read as the assistant's own. */
    const tag = (text: string): string => (speaker === undefined ? text : `${speaker} ${text}`);
    // A reply carries the id of the message it answers, never its text: "这个怎么改" needs the quote.
    const quotedId = quotedParentId(message);
    const quoted = quotedId.length > 0 ? await readQuoted(quotedId) : undefined;
    if (quoted !== undefined) log("feishu", "quoted message attached", { id: quotedId.slice(-8), chars: quoted.text.length });
    // A topic's back-and-forth never reaches us as events, so pull it in alongside the reply.
    const topic = await readThreadDigest(message);
    const withQuote = (text: string): string =>
      tag(`${topic}${quoted === undefined ? "" : quoteBlock(quoted)}${text}`);
    if (parsed.audioKey !== undefined) {
      const bytes = await downloadResource(message.message_id ?? "", parsed.audioKey, "file");
      if (bytes === undefined) return withQuote(`${parsed.text}\n（语音下载失败）`.trim());
      const asr = await transcribeAudio(bytes, "opus");
      if (!asr.ok) return withQuote(`${parsed.text}\n（语音转写失败：${asr.error}）`.trim());
      if (asr.text.length === 0) return withQuote(`${parsed.text}\n（语音里没听出内容）`.trim());
      return withQuote(`[语音转写] ${asr.text}${parsed.text.length > 0 ? `\n（随语音附带的文字）${parsed.text}` : ""}`);
    }
    if (parsed.imageKeys.length === 0) return withQuote(parsed.text);
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    for (const key of parsed.imageKeys.slice(0, 3)) {
      const image = await downloadImage(message.message_id ?? "", key);
      if (image !== undefined) images.push({ type: "image" as const, ...image });
      else console.warn(`[feishu] image ${key} could not be downloaded`);
    }
    if (images.length === 0) {
      return withQuote(`${parsed.text}\n（图片下载失败，只看到文字）`.trim());
    }
    // Anchor the model on the picture: without this it tends to keep talking about
    // whatever the previous turns were about and treat the image as decoration.
    const who = speaker === undefined ? config.feishu.ownerName : speaker;
    const hint = `${who} 发来 ${images.length} 张图片，先依据图片内容回答，图片是这条消息的主体`;
    const caption = parsed.text.length > 0 ? `${hint}\n${parsed.text}` : `${hint}\n看看这张图，告诉我重点。`;
    return [{ type: "text" as const, text: withQuote(caption) }, ...images];
  }

  const eventDispatcher = new Lark.EventDispatcher({}).register({
    "im.message.receive_v1": (data: IncomingMessage) => {
      // Ack before the turn, not after it. The SDK answers Feishu only once this handler resolves,
      // and a turn takes minutes — every event that waited for one was redelivered by Feishu, so
      // nearly every message arrived twice and the second copy was dropped by the in-memory set.
      // Never let a bad event take down the long connection either.
      void handle(data).catch((error) => {
        if (isWithdrawnError(error)) {
          log("feishu", "message withdrawn before reply", { messageId: data.message?.message_id });
          return;
        }
        console.error("[feishu] handler failed", error);
      });
    },
    "im.chat.member.bot.added_v1": (data: BotAddedEvent) => {
      // Ack before the lookup and the card: the bridge's answer is Feishu's ack, and a chat lookup
      // plus a DM is not something the long connection should wait for.
      void handleBotAdded(data).catch((error) => logError("feishu", "bot-added handler failed", error));
    },
    "card.action.trigger": async (data: CardAction) => {
      try {
        return await handleCardAction(data);
      } catch (error) {
        console.error("[feishu] card action failed", error);
        return {};
      }
    },
  });

  if (config.feishu.allowedChatIds.length === 0 && config.feishu.allowedSenderIds.length === 0) {
    console.warn(
      "[feishu] no allowlist configured: anyone who can reach this bot can run read/write/edit/bash. " +
        "Send one message, then copy the logged chat/sender ids into FEISHU_ALLOWED_CHAT_IDS / FEISHU_ALLOWED_SENDER_IDS.",
    );
  }

  // Nothing is listening on a socket any more, so stop() has only the interval to clear.
  let stopTransport = (): void => {};

  // feishu-gw owns the long connection and forwards each event here. The answer is returned
  // synchronously because a card action has to be: the gateway hands our reply straight back to
  // Feishu, which shows its own error if that takes more than about three seconds.
  gatewayIngress = async (payload) =>
    await eventDispatcher.invoke(
      {
        schema: "2.0",
        header: {
          event_id: payload.eventId ?? "",
          event_type: payload.eventType ?? (payload.type === "card" ? "card.action.trigger" : "im.message.receive_v1"),
          create_time: String(Date.now()),
        },
        event: payload.event,
      },
      { needCheck: false },
    );
  // Only the url: the endpoint object also carries the shared token, and a token in the log is a
  // token in every screenshot of the log.
  const endpoint = gatewayEndpoint();
  log("feishu", "transport go: events arrive from feishu-gw", { url: endpoint.url });

  /**
   * A message that reaches the owner even when the gateway cannot: the SDK's HTTP client is a
   * different path to the same app, so it keeps working while the gateway is the broken thing.
   */
  const tellOwnerDirect = async (text: string): Promise<void> => {
    const chat = await ownerChatId(runtime.harness, context).catch(() => undefined);
    if (chat === undefined) return;
    await sendTextDirect(chat, text);
  };

  /**
   * Restart the gateway process without knowing its label: the plist in LaunchAgents is the
   * record of what it was installed as. A gateway can hold a connection Feishu routes nothing
   * to (seen while bringing this up), and only a fresh process re-subscribes.
   *
   * The drain comes first: on 2026-12-03 17:18 the kick landed mid-answer and three replies were
   * lost. Waking a dead gateway up a second later is cheap; resending a lost answer to Alex is
   * not possible.
   */
  const kickGateway = async (): Promise<string> => {
    const drain = await drainGateway();
    if (drain.pending > 0) {
      log("feishu", "gateway still busy; restarting anyway", { pending: drain.pending, waitedMs: drain.waitedMs });
    }
    const dir = join(homedir(), "Library", "LaunchAgents");
    const plist = (await readdir(dir).catch(() => [] as string[])).find((name) => name.endsWith("feishu-gw.plist"));
    if (plist === undefined) return "no launchd job found";
    const label = plist.replace(/\.plist$/, "");
    return await new Promise<string>((resolve) => {
      const child = spawn("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 501}/${label}`], {
        stdio: "ignore",
      });
      child.on("error", (error) => resolve(`kickstart failed: ${error.message}`));
      child.on("exit", (code) => resolve(code === 0 ? `kickstart ${label}` : `kickstart exited ${code}`));
    });
  };

  let watch = { misses: 0, alertedAt: 0 };
  /**
   * The watchdog watches the *connection*, not the traffic. A gateway that is connected and quiet
   * is what a normal evening looks like — and after every restart it is quiet until the next
   * message arrives, which is exactly when an alert would be wrong. `ready` (connected *and* has
   * received something) still drives status; silence beyond that is reported, never alerted on.
   */
  const pollGateway = async (): Promise<void> => {
    let healthy = false;
    let why = "";
    try {
      const response = await fetch(`${endpoint.url}/healthz`, { signal: AbortSignal.timeout(5_000) });
      const health = (await response.json()) as { connected?: boolean; ready?: boolean; dropped?: number };
      healthy = health.connected === true;
      why = "网关在跑，但连不上飞书";
      const ready = health.ready === true;
      if (ready) {
        markFeishuReady(feishuStatus);
        if ((health.dropped ?? 0) > 0) {
          log("feishu", "feishu-gw reported dropped events", { dropped: health.dropped });
        }
      } else {
        const message = !healthy
          ? "feishu-gw is up but not connected to Feishu"
          : "feishu-gw connected, nothing received yet";
        markFeishuNotReady(feishuStatus, (health.dropped ?? 0) > 0 ? `feishu-gw dropped ${health.dropped} event(s)` : message);
      }
    } catch (error) {
      why = `网关进程没应答（${endpoint.url}）`;
      markFeishuDisconnected(feishuStatus, (error as Error)?.message ?? String(error));
    }
    const step = gatewayWatchStep(watch, healthy, Date.now());
    watch = step.state;
    if (step.act === "alert") {
      const minutes = Math.max(1, Math.round((Date.now() - feishuStatus.downSince) / 60_000));
      logError("feishu", `feishu-gw not ready for ${minutes}min (${why})`, undefined);
      const outcome = await kickGateway().catch((error: unknown) => `kickstart failed: ${String(error)}`);
      log("feishu", `gateway restart attempted: ${outcome}`);
      await tellOwnerDirect(
        `⚠️ 飞书网关失联约 ${minutes} 分钟\n` +
          `收不到新消息，也发不出去（${why}）。\n` +
          `已尝试重启网关：${outcome}。若这条之后仍无动静，手动跑 ./scripts/agentctl status。`,
      ).catch((error: unknown) => logError("feishu", "could not report gateway outage", error));
    } else if (step.act === "recovered") {
      log("feishu", "feishu-gw is ready again");
      await tellOwnerDirect("✅ 飞书网关恢复了，消息收发正常。").catch(() => {});
    }
  };
  const watchTimer = setInterval(() => void pollGateway(), 30_000);
  watchTimer.unref();
  stopTransport = () => clearInterval(watchTimer);
  // A crash or redeploy leaves the conversation resuming in this process while the
  // old card has no owner. Reacquire the submission, wait for it, deliver the answer
  void runLeftoverCardRecovery({ BOOT_ID, deliverAnswer, patchCard, pingDone, renderAnswerBody, runtime, settleMark });
  // as a message, and close the card — the durable equivalent of "it kept working".

  return {
    async notifyOwner(text: string): Promise<void> {
      const chat = await ownerChatId(runtime.harness, context).catch(() => undefined);
      if (chat === undefined) {
        // Before the owner has ever written, there is no chat to send to; the log is the only trace.
        log("feishu", "boot notice dropped: owner chat unknown");
        return;
      }
      await sendNotice(chat, text);
    },
    stop() {
      // Every waiter is told no and no timer survives; the registry is the only place that knows
      // what was still pending.
      dropAllApprovals();
      stopTransport();
      clearInterval(outboxTimer);
      feishuStarted = false;
      gatewayIngress = undefined;
      setNotifier(undefined);
      setTurnStarter(undefined);
      setApprovalDecider(undefined);
    },
  };
}



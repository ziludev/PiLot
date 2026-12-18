import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";
import { adoptChatLevels, chatAccess, levelOf, ownerChatId, setChatLevel, setIsolatedPolicy, type ChatLevel } from "./access.ts";
import { dropAllApprovals, registerApproval } from "./approvals.ts";
import { setApprovalDecider, setNotifier, setTurnStarter, type ApprovalDecision, type ApprovalRequest } from "./channel.ts";
import { config, requireFeishuCredentials, requireFeishuOwner } from "./config.ts";
import { noteDecision } from "./decisions.ts";
import { createFeishuCardActions } from "./feishu-card-actions.ts";
import { type CardButton, type CardExtras, card, type ApprovalOutcome, approvalVerdict, approvalCard } from "./feishu-card-builder.ts";
import { createFeishuDelivery } from "./feishu-delivery.ts";
import { drainGateway, gatewayClient, gatewayEndpoint, type FeishuIm } from "./feishu-gw.ts";
import { createFeishuInbound } from "./feishu-inbound.ts";
import { isWithdrawnError } from "./feishu-live-card.ts";
import { gatewayWatchStep } from "./feishu-metadata.ts";
import { type IncomingMessage, type CardAction, getBotOpenId, setBotOpenId, setLarkClient, senderLabel, ownerDmTarget, botAddedCard, senderName } from "./feishu-parsing.ts";
import { runLeftoverCardRecovery } from "./feishu-recovery.ts";
import {
  createChatInfoCache,
  markFeishuDisconnected,
  markFeishuNotReady,
  markFeishuReady,
  type FeishuStatus,
} from "./feishu-state.ts";
import { cancelQueuedTurns } from "./feishu-turn-queue.ts";
import { context, type AgentRuntime } from "./harness.ts";
import { elapsed } from "./ketchup.ts";
import { log, logError } from "./log.ts";
import { drain as drainOutbox, hold as holdForRetry } from "./outbox.ts";
import { createPendingAsks } from "./pending-ask.ts";
import { SurfaceMetaDoc, updateSurfaceMeta } from "./surface-meta.ts";
import { idNumber, toConversationId } from "./ids.ts";

export { gatewayWatchStep, sniff } from "./feishu-metadata.ts";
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
export {
  collectBurst,
  type UserContent,
  mergeUserContent,
  type TurnSlot,
  enqueueTurn,
  cancelQueuedTurns,
} from "./feishu-turn-queue.ts";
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

/** Identity of this process for card delivery claims. */
const BOOT_ID = `boot:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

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
  const conversation = await runtime.harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("feishu", "could not load conversation to stop", error); return undefined; });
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
      const meta = (await runtime.harness.snapshot(SurfaceMetaDoc, context).catch((error: unknown) => { logError("feishu", "could not snapshot surface meta", error); return undefined; }))?.surfaces[chatId];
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
  const { sendText, sendTextDirect, patchCardContent, patchCard, pingDone, deliverAnswer, settleMark, sendNotice, turnContextLabel, runRoutineTurn, sendHeld, liveCard } = feishuDelivery;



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
    const ownerChat = await ownerChatId(runtime.harness, context).catch((error: unknown) => { logError("feishu", "could not resolve owner chat for approval", error); return undefined; });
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
      ).catch((error: unknown) => logError("feishu", "could not notify chat of missing owner DM", error));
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

  /** The second button on every "do you want to open this chat" card: nothing happens, on purpose. */
  const ignoreButton: CardButton = { label: "忽略", value: { kind: "ignore" }, type: "default" };

  /**
   * Where a card for the owner goes. Their DM is learned from their first message; before that the
   * owner's open_id addresses the very same conversation, so a card is never silently dropped for
   * want of a chat id.
   */
  async function ownerDmTargetNow(): Promise<{ id: string; type: "chat_id" | "open_id" } | undefined> {
    const chat = await ownerChatId(runtime.harness, context).catch((error: unknown) => { logError("feishu", "could not resolve owner DM target", error); return undefined; });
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
  const { handle } = createFeishuInbound({
    bootId: BOOT_ID,
    client,
    im,
    runtime,
    delivery: feishuDelivery,
    pendingAsks,
    helpText: HELP,
    ignoreButton,
    groupInstructions,
    mentionFor,
    stopConversation,
    threadForChat,
    rememberChatInfo,
    chatInfo,
    sendOwnerCard,
    openGroup,
  });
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
    const info = await chatInfo(chatId).catch((error: unknown) => { logError("feishu", "could not read joined group info", error); return undefined; });
    const operator = data.operator_id?.open_id ?? "";
    const inviter =
      operator.length === 0
        ? "（事件里没带，可能是在开放平台后台加的）"
        : senderLabel(await senderName(operator).catch((error: unknown) => { logError("feishu", "could not resolve group adder name", error); return undefined; }), operator);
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



  /** Every step a shared group needs: remember it is open, and give its conversation the rules. */
  async function openGroup(chatId: string, instructions: string): Promise<void> {
    // One level replaces the old pair of lists: the chat is a group, which is also what the gate
    // and the memory isolation read.
    await setChatLevel(runtime.harness, context, chatId, "group");
    const conv = await runtime.conversationFor(chatId);
    await setIsolatedPolicy(runtime.harness, context, idNumber(conv.id));
    await conv.configure({ instructions }, context);
    log("feishu", "group opened", { chatId });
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
        logError("feishu", "handler failed", error);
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
        logError("feishu", "card action failed", error);
        return {};
      }
    },
  });

  if (config.feishu.allowedChatIds.length === 0 && config.feishu.allowedSenderIds.length === 0) {
    log(
      "feishu",
      "no allowlist configured: anyone who can reach this bot can run read/write/edit/bash; send one message then copy chat/sender ids into FEISHU_ALLOWED_CHAT_IDS / FEISHU_ALLOWED_SENDER_IDS",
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
    const chat = await ownerChatId(runtime.harness, context).catch((error: unknown) => { logError("feishu", "could not resolve owner chat for direct notice", error); return undefined; });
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
      await tellOwnerDirect("✅ 飞书网关恢复了，消息收发正常。").catch((error: unknown) => logError("feishu", "could not send gateway recovery notice", error));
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
      const chat = await ownerChatId(runtime.harness, context).catch((error: unknown) => { logError("feishu", "could not resolve owner chat for notifyOwner", error); return undefined; });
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



import type * as Lark from "@larksuiteoapi/node-sdk";
import {
  chatAccess,
  chatTopicOf,
  levelOf,
  rememberOwnerChat,
  setChatLevel,
  setChatTurn,
  setIsolatedPolicy,
  setMemoryFrom,
  type ChatLevel,
} from "../core/access.ts";
import { record } from "../core/audit.ts";
import { attachReaction, attachSubmission, claimForDelivery, clearCardPending, markCardDelivered, markCardPending } from "../core/cards.ts";
import { markTree } from "../git/changes.ts";
import { takeClarify, takePendingClarify } from "../extensions/clarify.ts";
import { settledClarifyCard } from "./clarify-card.ts";
import { config } from "../config.ts";
import { takeDecisions } from "../core/decisions.ts";
import { takeDone } from "../extensions/done.ts";
import { GROUP_MEMO_INPUT, continueButton } from "./card-builder.ts";
import { type CardButton, type CardExtras } from "./card-types.ts";
import { WORKING_HEADER, verdictHeader } from "./card-status.ts";
import { runCommands, runEarlyCommands, type CommandRuntime, type EarlyCommandRuntime } from "./commands.ts";
import { createFeishuContent } from "./content.ts";
import { beginHandler } from "./handlers.ts";
import type { FeishuDelivery } from "./delivery.ts";
import type { FeishuIm } from "./gw.ts";
import {
  addressedToUs,
  parseContent,
  rejectionReason,
  senderLabel,
  senderName,
  speakerTag,
  wantsThread,
  type IncomingMessage,
} from "./parsing.ts";
import {
  createFeishuSettler,
  type AuthorizedInbound,
  type FeishuMessage,
  type FeishuSettlerRuntime,
  type PreparedTurn,
  type TurnExecution,
} from "./settle.ts";
import { collectBurst, enqueueTurn, mergeUserContent, type UserContent } from "./turn-queue.ts";
import { firstDelivery } from "../core/inbound-dedupe.ts";
import { log, logError } from "../log.ts";
import type { PendingAsks } from "../core/pending-ask.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import { lookupMessage, topicTitle } from "../core/threads.ts";
import { turnEnded, turnStarted } from "../extensions/turn-lifecycle.ts";
import { recordVerdict } from "../core/verdicts.ts";
import { idNumber } from "../ids.ts";

export type ChatInfoSummary = {
  name?: string;
  owner?: string;
  members?: number;
  topic?: boolean;
  chatType?: "p2p" | "group";
};

export interface FeishuChatMeta {
  threadForChat: (chatId: string) => Promise<boolean>;
  rememberChatInfo: (chatId: string) => Promise<void>;
  chatInfo: (chatId: string) => Promise<ChatInfoSummary | undefined>;
}

export type FeishuInboundRuntime = Pick<
  AgentRuntime,
  "harness" | "conversationFor" | "conversationForThread" | "budget"
> &
  FeishuSettlerRuntime &
  EarlyCommandRuntime &
  CommandRuntime;

export interface FeishuInboundDeps {
  bootId: string;
  client: Lark.Client;
  im: FeishuIm;
  runtime: FeishuInboundRuntime;
  delivery: FeishuDelivery;
  chatMeta: FeishuChatMeta;
  pendingAsks: PendingAsks<IncomingMessage>;
  helpText: string;
  ignoreButton: CardButton;
  groupInstructions: (topic?: string, viewer?: "owner" | "member") => string;
  mentionFor: (event: IncomingMessage, message: NonNullable<IncomingMessage["message"]>) => string | undefined;
  stopConversation: (
    runtime: Pick<AgentRuntime, "harness">,
    conversationId: number,
    options?: { all?: boolean },
  ) => Promise<{ cancelled: number; aborted: boolean }>;
  sendOwnerCard: (
    markdown: string,
    meta: string,
    buttons: CardButton[],
    memo?: CardExtras["memo"],
  ) => Promise<string | undefined>;
  openGroup: (chatId: string, instructions: string) => Promise<void>;
}

/**
 * Orchestrates inbound Feishu messages through four explicit stages:
 *   1. `authorizeInbound` — dedupe, access control, stranger/onboarding notices, early commands.
 *   2. `prepareTurn` — conversation resolution, slash commands, burst batching, live card & queue slot.
 *   3. `executeTurn` — content assembly, submission, single auto-continue on turn_limit, delivery claim.
 *   4. `settleTurn` (in `feishu-settle.ts`) — card delivery, ping, page-turn / compaction.
 */
export function createFeishuInbound(deps: FeishuInboundDeps) {
  const {
    bootId,
    client,
    im,
    runtime,
    delivery,
    chatMeta,
    pendingAsks,
    helpText,
    ignoreButton,
    groupInstructions,
    mentionFor,
    stopConversation,
    sendOwnerCard,
    openGroup,
  } = deps;
  const { threadForChat, rememberChatInfo, chatInfo } = chatMeta;
  const {
    sendText,
    patchCardContent,
    deliverAnswer,
    replyCard,
    replyText,
    markWorking,
    settleMark,
    downloadResource,
    downloadImage,
    turnContextLabel,
    sendHeld,
    liveCard,
  } = delivery;

  const { quoteIsOurs, buildUserContent } = createFeishuContent({
    client,
    im,
    runtime,
    downloadResource,
    downloadImage,
  });
  const { settleTurn } = createFeishuSettler({ runtime, delivery });

  /** Replies in a topic group belong inside the topic, whoever started it. */
  const threadFor = async (message: NonNullable<IncomingMessage["message"]>): Promise<boolean> =>
    wantsThread(message, await threadForChat(message.chat_id ?? ""));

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
    const senderLabelText = senderLabel(await senderName(senderId).catch((error: unknown) => { logError("feishu", "could not resolve stranger sender name", error); return undefined; }), senderId);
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

  /** Stage 1: dedupe, access control, stranger/onboarding notices, and pre-turn commands. */
  async function authorizeInbound(
    event: IncomingMessage,
    message: FeishuMessage,
    options: { replay?: boolean },
  ): Promise<AuthorizedInbound | undefined> {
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
        log("feishu", "duplicate delivery ignored", { messageId: message.message_id });
        return undefined;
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
    const access = await chatAccess(runtime.harness, context).catch((error: unknown) => {
      logError("feishu", "could not read chat access on inbound message", error);
      return {} as Record<string, ChatLevel>;
    });
    const level = levelOf(message.chat_id, access, config.feishu.allowedChatIds);
    // A group's own name belongs in the rail; the event never carries it, so ask once.
    if (level !== "closed" && message.chat_id.startsWith("oc_")) {
      // Awaited: whether this is a topic group decides where the answer goes, and the lookup is
      // cached after the chat's first message.
      await rememberChatInfo(message.chat_id).catch((error: unknown) => logError("feishu", "could not remember chat info", error));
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
      void rememberOwnerChat(runtime.harness, context, message.chat_id).catch((error: unknown) => logError("feishu", "could not remember owner chat", error));
      if (level !== "owner") {
        void setChatLevel(runtime.harness, context, message.chat_id, "owner").catch((error: unknown) => logError("feishu", "could not set owner chat level", error));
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
      const who = senderLabel(await senderName(senderId).catch((error: unknown) => { logError("feishu", "could not resolve sender name", error); return undefined; }), senderId);
      const asked = await sendOwnerCard(
        `**有人在你专属的会话里 @ 我**\n- 会话：\`${message.chat_id}\`\n- 发送者：${who}\n- 内容：${text.replace(/[\n`]/g, " ").slice(0, 200) || "（非文字消息）"}\n\n现在这个会话只对你开放，所以我没有回答他。`,
        "对方没有收到回复",
        [{ label: "开放给所有人", value: { kind: "open-chat", chatId: message.chat_id }, type: "primary" }, ignoreButton],
      ).catch((error: unknown) => {
        logError("feishu", "could not send owner-only access card", error);
        return false;
      });
      if (asked) pendingAsks.remember(message.chat_id, event, text);
    }

    // Self-service onboarding: the owner authorizes a new group from the group. A group is
    // shared, so /allow opens it in one step — its members then need no per-person card, and
    // none of them sees the owner's memory.
    if (await runEarlyCommands({ groupInstructions, isOwner, message, openGroup, ownerName, runtime, sendHeld, sendText, text })) {
      return undefined;
    }
    if (isGroupChat && !isOwner) {
      log("feishu", "member turn", { chatId: message.chat_id, sender: senderId.slice(-6) });
    }
    if (reason === "chat-not-allowed" && isOwner) {
      // Log the text: if /allow did not match, seeing what arrived is the whole diagnosis.
      log("feishu", "unknown chat, asking owner to authorize", {
        chatId: message.chat_id,
        text: text.slice(0, 40),
        type: message.message_type,
      });
      // The owner asked in a group that is not open yet. Asking back in the same group would show
      // everybody the authorization flow and the internal chat id, so the question goes to the DM.
      const info = await chatInfo(message.chat_id).catch((error: unknown) => { logError("feishu", "could not read chat info", error); return undefined; });
      const asked = await sendOwnerCard(
        `**这个群还没开通**\n- 群名：${info?.name ?? "（读不到）"}\n- 群号：\`${message.chat_id}\`\n- 你刚才的话：${text.replace(/[\n`]/g, " ").slice(0, 200) || "（非文字消息）"}\n\n点「开通本群」就等于以前在这里发 /allow。`,
        "你这条消息我没有处理",
        [{ label: "开通本群", value: { kind: "open-chat", chatId: message.chat_id }, type: "primary" }, ignoreButton],
        GROUP_MEMO_INPUT,
      ).catch((error: unknown) => {
        logError("feishu", "could not send group onboarding card", error);
        return false;
      });
      if (asked) pendingAsks.remember(message.chat_id, event, text);
      return undefined;
    }
    const summary = `chat=${message.chat_id} chat_type=${message.chat_type ?? "?"} sender=${
      event.sender?.sender_id?.open_id ?? "?"
    }`;
    if (reason !== undefined) {
      log("feishu", `ignored (${reason})`, summary);
      return undefined;
    }
    log("feishu", "accepted", {
      chat: message.chat_id,
      chatType: message.chat_type ?? "?",
      sender: event.sender?.sender_id?.open_id ?? "?",
      msg: message.message_id,
      type: message.message_type,
      images: parsed.imageKeys.length,
      thread: message.thread_id ?? "-",
      root: message.root_id ?? "-",
      parent: message.parent_id ?? "-",
      text: text.slice(0, 60),
    });

    return { event, message, replyTargetId, say, parsed, text, owner, senderId, isOwner, isGroupChat, ownerName };
  }

  /** Stage 2: resolve conversation/thread, handle slash commands, burst, card creation, queueing and group policy. */
  async function prepareTurn(inbound: AuthorizedInbound): Promise<PreparedTurn | undefined> {
    const { event, message, replyTargetId, say, parsed, text, senderId, isOwner, isGroupChat, ownerName } = inbound;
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
    // and a leftover "@ /stop" both have to reach the /stop branch.
    if (
      await runCommands({
        text,
        HELP: helpText,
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
      })
    ) {
      return undefined;
    }

    const budget = await runtime.budget(chatId);
    if (!budget.allowed) {
      await sendText(
        chatId,
        `今日额度已用完（$${budget.spentToday.toFixed(2)} / $${budget.limit.toFixed(2)}）。明天自动重置，或调大 AGENT_DAILY_BUDGET_USD。`,
      );
      return undefined;
    }

    // Feishu redelivers an event whose ack was lost (a long-connection reconnection, a restart),
    // and a replay carries the original message id. That message already has its transcript entry,
    // so the turn is over: without this check the replay finds the finished submission, settles in
    // a second, and posts the old answer again as a brand-new card.
    if ((await lookupMessage(runtime.harness, context, message.message_id).catch((error: unknown) => { logError("feishu", "could not check message index", error); return undefined; })) !== undefined) {
      log("feishu", "duplicate event ignored", { chatId, messageId: message.message_id });
      return undefined;
    }

    const convId = idNumber(conversation.id);
    // One thought split over two messages is one turn (see collectBurst).
    const burst = await collectBurst(convId, { message, parsed, senderId, isOwner });
    if (burst === undefined) return undefined;

    log("feishu", "turn start", { chatId, conversationId: conversation.id, type: message.message_type, batched: burst.length });
    const replyOptions = { thread: await threadFor(message), mention: mentionFor(event, message) };
    const rawPrompt = (burst.length === 1 ? parsed.text : burst.map((entry) => entry.parsed.text).join(" / ")).trim();
    const contextLabel = await turnContextLabel(convId, chatId).catch((error: unknown) => { logError("feishu", "could not compute turn context label", error); return undefined; });
    const opening =
      parsed.audioKey !== undefined
        ? "🎧 听语音…"
        : parsed.imageKeys.length > 0
          ? "🖼️ 看图…"
          : "已收到，处理中…";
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
          title: "处理中",
          ...(contextLabel === undefined ? {} : { subtitle: contextLabel }),
          tags: [{ text: "准备中", color: "blue" }],
        },
        ...(burst.length > 1 && rawPrompt.length > 0 ? { extras: { prompt: rawPrompt } } : {}),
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
      ).catch((error: unknown) => logError("feishu", "could not notify user of failed card creation", error));
      return undefined;
    }
    log("feishu", "card created", cardId);
    const requestId = `feishu:${message.message_id}`;
    await markCardPending(runtime.harness, context, requestId, {
      cardId,
      chatId,
      conversationId: convId,
      messageId: replyTargetId,
      thread: await threadFor(message),
      chatType: message.chat_type,
    }).catch((error) => logError("feishu", "could not record pending card", error));

    // If the run stalls (provider hang, restart mid-run), say so instead of spinning forever.
    const card = liveCard(conversation, cardId, burst.length > 1 ? rawPrompt : "", startedAt, contextLabel);
    card.stall(300_000);

    // The card's own life, as one value instead of a flag per concern: only a live card may be
    // patched, and settling is a transition rather than "set finished, then remember to check it in
    // every callback that can still fire". A late watcher or heartbeat therefore cannot put
    // "思考中…" back on a finished card, and a new patch site cannot forget the rule.
    const slot = enqueueTurn(convId);
    try {
      if (slot.queued) {
        // `pi.live` describes one run per conversation — whatever is running now. A card that starts
        // watching while its own turn is still in line therefore renders the *previous* turn's steps,
        // and two cards show the same work. A queued card only says it is in line; it starts watching
        // when its own turn starts.
        card.setStatus(`⏸️ 排队中 · 上一条还在跑`);
        const turnLock = await slot.acquire();
        if (turnLock.status === "cancelled") {
          // Stopped lands on the message it was pressed for. This one never ran, so there is nothing
          // to recover: the card says so and the turn does not touch the conversation.
          log("feishu", "queued turn cancelled", { chatId, requestId });
          // Released before painting: the card patch can fail, and a lost patch must not leave every
          // later message in this chat waiting forever.
          slot.done();
          await card.finish();
          await clearCardPending(runtime.harness, context, requestId).catch((error: unknown) => logError("feishu", "could not clear cancelled pending card", error));
          await deliverAnswer(
            chatId,
            cardId,
            "这条排队时被撤掉了，前面那轮继续跑。要它的话，再发一次。",
            "🗑️ 撤销",
            undefined,
            { template: "grey", title: "🗑️ 已撤销" },
          );
          return undefined;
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
        const topic = await chatTopicOf(runtime.harness, context, convId).catch((error: unknown) => { logError("feishu", "could not read chat topic", error); return undefined; });
        await setIsolatedPolicy(runtime.harness, context, convId).catch((error: unknown) => logError("feishu", "could not set isolated group policy", error));
        if (threadKey !== undefined) {
          const homeId = idNumber((await runtime.conversationFor(chatId)).id);
          if (homeId !== convId) {
            await setMemoryFrom(runtime.harness, context, convId, homeId).catch((error: unknown) =>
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
        await setChatTurn(runtime.harness, context, convId, turnIsOwner ? "owner" : "member").catch((error: unknown) =>
          logError("feishu", "could not mark the turn", error),
        );
      }
    } catch (error) {
      slot.done();
      throw error;
    }

    return {
      inbound,
      chatId,
      startedAt,
      conversation,
      convId,
      budget,
      burst,
      replyOptions,
      rawPrompt,
      contextLabel,
      cardId,
      requestId,
      card,
      slot,
    };
  }

  /** Stage 3: submit input, auto-continue once on turn_limit, record verdict, and claim delivery. */
  async function executeTurn(prepared: PreparedTurn): Promise<TurnExecution> {
    const { inbound, chatId, startedAt, conversation, convId, burst, requestId, card } = prepared;
    const { message, owner } = inbound;
    const contents: UserContent[] = [];
    for (const entry of burst) {
      const entryOwner = owner.includes(entry.senderId);
      const speaker =
        entry.message.chat_type === "p2p"
          ? undefined
          : speakerTag(entryOwner, entry.senderId, entryOwner ? undefined : await senderName(entry.senderId).catch((error: unknown) => { logError("feishu", "could not resolve burst sender name", error); return undefined; }));
      contents.push(await buildUserContent(entry.message, entry.parsed, speaker));
    }
    const userContent = mergeUserContent(contents);
    // Marked before the turn's first write, so the finished card can name what this turn changed
    // and not the uncommitted mess that was already in the tree when it started.
    const turnAgent = await conversation.agent(context).catch((error: unknown) => { logError("feishu", "could not read conversation agent", error); return undefined; });
    const workDir = turnAgent?.cwd ?? config.workspace;
    const treeMark = await markTree(workDir).catch((error: unknown) => { logError("feishu", "could not mark worktree before turn", error); return undefined; });
    turnStarted(convId);
    const submission = await conversation.submit({ type: "input", content: userContent, requestId }, context);
    await attachSubmission(runtime.harness, context, requestId, idNumber(submission.id)).catch((error) =>
      logError("feishu", "could not attach submission", error),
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
        await attachSubmission(runtime.harness, context, requestId, idNumber(continued.id)).catch((error) =>
          logError("feishu", "could not attach continued submission", error),
        );
        const rest = await continued.wait(context).catch((error: unknown) => { logError("feishu", "continued turn wait failed", error); return undefined; });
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
    const claimed = await claimForDelivery(runtime.harness, context, requestId, bootId).catch((error) => {
      logError("feishu", "could not claim card for delivery", error);
      return undefined;
    });
    if (claimed !== undefined && !claimed.claimed) {
      log("feishu", "card delivery already claimed", { requestId, found: claimed.found });
      return {
        settled,
        answerEntry,
        autoContinued,
        decisions,
        claim,
        clarify,
        turnSeconds,
        turnAgent,
        workDir,
        treeMark,
        claimed: false,
        ownsPending: false,
      };
    }
    if (claimed === undefined) {
      log("feishu", "could not claim card for delivery", { requestId });
      return {
        settled,
        answerEntry,
        autoContinued,
        decisions,
        claim,
        clarify,
        turnSeconds,
        turnAgent,
        workDir,
        treeMark,
        claimed: false,
        ownsPending: true,
      };
    }
    return {
      settled,
      answerEntry,
      autoContinued,
      decisions,
      claim,
      clarify,
      turnSeconds,
      turnAgent,
      workDir,
      treeMark,
      claimed: true,
      ownsPending: true,
    };
  }

  async function handle(event: IncomingMessage, options: { replay?: boolean } = {}): Promise<void> {
    const end = beginHandler();
    try {
      await handleEvent(event, options);
    } finally {
      end();
    }
  }

  async function handleEvent(event: IncomingMessage, options: { replay?: boolean } = {}): Promise<void> {
    const raw = event.message;
    if (raw?.message_id === undefined || raw.chat_id === undefined) return;
    const message: FeishuMessage = { ...raw, message_id: raw.message_id, chat_id: raw.chat_id };

    const inbound = await authorizeInbound(event, message, options);
    if (inbound === undefined) return;

    const prepared = await prepareTurn(inbound);
    if (prepared === undefined) return;

    // The two marks on the message this turn answers: 👀 while it runs, ✅ once it lands. Declared
    // outside the try so the finally can settle them on every exit, including a throw.
    let answered = false;
    let ownsPending = true;
    let reactionId: string | undefined;

    try {
      reactionId = await markWorking(inbound.replyTargetId);
      // Written down before the turn can die: the mark has to come off the message even when this
      // process never reaches its own finally. Recovery reads it from the same card record.
      if (reactionId !== undefined) {
        await attachReaction(runtime.harness, context, prepared.requestId, reactionId).catch((error) =>
          logError("feishu", "could not record the mark", error),
        );
      }
      const execution = await executeTurn(prepared);
      ownsPending = execution.ownsPending;
      if (!execution.claimed) return;
      answered = await settleTurn(prepared, execution);
    } catch (error) {
      logError("feishu", "turn failed", error);
      await deliverAnswer(
        prepared.chatId,
        prepared.cardId,
        `原因：${(error as Error).message}\n\n进度都在，点「继续」接着做。`,
        "",
        continueButton(message.message_id),
        verdictHeader({ template: "red", title: "出错了" }, {
          subtitle: prepared.contextLabel,
          icon: { token: "warning_outlined", color: "red" },
        }),
        undefined,
        undefined,
        { callout: "red-50", ...(prepared.burst.length > 1 && prepared.rawPrompt.length > 0 ? { prompt: prepared.rawPrompt } : {}) },
      );
      await markCardDelivered(runtime.harness, context, prepared.requestId, false).catch((error: unknown) =>
        logError("feishu", "could not mark failed card delivered", error),
      );
    } finally {
      prepared.slot.done();
      await prepared.card.finish();
      if (ownsPending) await clearCardPending(runtime.harness, context, prepared.requestId).catch((error: unknown) => logError("feishu", "could not clear pending card", error));
      if (reactionId !== undefined) await settleMark(inbound.replyTargetId, reactionId, answered);
      turnEnded(prepared.convId);
    }
  }

  return { handle };
}

import { Harness, type Conversation, type EntryId } from "@earendil-works/pi-durable";
import { log, logError } from "./log.ts";
import { note } from "./core/notes.ts";
import { config } from "./config.ts";
import { HandoffDoc, takeRequest } from "./extensions/handoff.ts";
import { context, ChatsToken } from "./runtime-types.ts";
import { stepHint, type ToolStep } from "./core/details.ts";
import { answerBlocksInTx, answerTextInTx, type AnswerBlock } from "./core/answer.ts";
import { rememberSurface } from "./core/channel.ts";
import { bindProject, chatBranchOf, projectOf, setChatBranch } from "./runtime/projects.ts";
import { forkAt, lookupMessage, lookupThread, recordMessage, recordThread, threadIndex } from "./core/threads.ts";
import { idNumber, toConversationId, toEntryId } from "./ids.ts";

type HarnessInstance = Awaited<ReturnType<typeof Harness.open>>;
export interface ThreadServiceDeps {
  harness: HarnessInstance;
  agentChangeNow: () => Promise<{
    model: { provider: string; modelId: string };
    thinkingLevel: typeof config.thinkingLevel;
    cwd: string;
    maxTurns: number;
  }>;
  ensureCheckout: (conversationId: number) => Promise<string | undefined>;
  cwdOf: (conversationId: number) => Promise<string>;
  projectPathOf: (conversationId: number) => Promise<string>;
  conversationFor: (surfaceId: string) => Promise<Conversation>;
}

/** Thread/fork/handoff and transcript reading for one runtime. */
export function createThreadServices({ harness, agentChangeNow, ensureCheckout, cwdOf, projectPathOf, conversationFor }: ThreadServiceDeps) {
  async function surfaceOf(conversationId: number): Promise<string | undefined> {
    const mapping = await harness.snapshot(ChatsToken, context).catch((error: unknown) => { logError("harness", "could not snapshot chats for surfaceOf", error); return undefined; });
    for (const [surfaceId, id] of Object.entries(mapping?.chats ?? {})) {
      if ((idNumber(id)) === conversationId) return surfaceId;
    }
    return undefined;
  }

  async function attachSurface(conversationId: number): Promise<void> {
    const mapping = await harness.snapshot(ChatsToken, context).catch((error: unknown) => { logError("harness", "could not snapshot chats for attachSurface", error); return undefined; });
    for (const [surfaceId, id] of Object.entries(mapping?.chats ?? {})) {
      if ((idNumber(id)) === conversationId) rememberSurface(conversationId, surfaceId);
    }
  }

  /**
   * Turn the page a finished turn asked for: a new conversation on the same project and in the same
   * checkout, with the note it wrote as the page's only context. The old page keeps its transcript
   * and gets one line saying where the work went; the chat's mapping moves, so the next message
   * lands on the new page.
   */
  async function turnPage(conversationId: number): Promise<number | undefined> {
    const doc = await harness.snapshot(HandoffDoc, context).catch((error: unknown) => { logError("harness", "could not snapshot handoff doc", error); return undefined; });
    const asked = takeRequest(doc, conversationId);
    if (asked === undefined) return undefined;
    const surfaceId = await surfaceOf(conversationId);
    if (surfaceId === undefined) return undefined;
    const projectId = await projectOf(harness, context, conversationId).catch((error: unknown) => { logError("harness", "could not read project for handoff", error); return undefined; });
    // The new page works where the old one did. A fresh worktree would leave the uncommitted half
    // of the work behind, which is the one thing a handoff must not do.
    const cwd = await cwdOf(conversationId).catch((error: unknown) => { logError("harness", "could not resolve cwd for handoff", error); return undefined; });
    const base = await agentChangeNow();
    const created = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: cwd === undefined ? base : { ...base, cwd } },
      context,
    );
    const next = idNumber(created.id);
    if (projectId !== undefined) await bindProject(harness, context, next, projectId);
    const branch = await chatBranchOf(harness, context, conversationId).catch((error: unknown) => { logError("harness", "could not read branch for handoff", error); return undefined; });
    if (branch !== undefined) await setChatBranch(harness, context, next, branch);
    await harness.commit(async (tx) => {
      const chats = await tx.doc(ChatsToken);
      chats.chats[surfaceId] = next;
      const handoff = await tx.doc(HandoffDoc);
      handoff.byConversation[String(next)] = { text: asked.text, at: asked.at, from: conversationId };
      // One page turn per note: a second finished turn must not open another page.
      delete handoff.byConversation[String(conversationId)];
    }, context);
    rememberSurface(next, surfaceId);
    const previous = await harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("harness", "could not load previous conversation for handoff", error); return undefined; });
    if (previous !== undefined) {
      await note(previous, context, `已翻页：接着做的是会话 #${String(next)}（交接笔记已带过去）。`);
    }
    log("handoff", "turned the page", { from: conversationId, to: next, surfaceId });
    return next;
  }

  async function conversationForThread(
    surfaceId: string,
    options: { threadKey?: string; parentMessageId?: string; title?: string },
  ): Promise<Conversation> {
    const threadKey = options.threadKey ?? options.parentMessageId;
    if (threadKey !== undefined) {
      const known = await lookupThread(harness, context, threadKey);
      if (known !== undefined) {
        const existing = await harness.conversation(
          toConversationId(known.conversationId),
          context,
        );
        if (existing !== undefined) {
          await ensureCheckout(idNumber(existing.id));
          rememberSurface(idNumber(existing.id), surfaceId);
          // A fork made before topics were named takes one from its next message, once.
          if (options.title !== undefined && known.title === undefined) {
            await recordThread(harness, context, threadKey, known.conversationId, undefined, surfaceId, options.title).catch(
              (error: unknown) => logError("harness", "could not backfill thread title", error),
            );
          }
          return existing;
        }
      }
      // First message of this thread: fork the chat conversation where it branched off.
      const anchor =
        options.parentMessageId === undefined
          ? undefined
          : await lookupMessage(harness, context, options.parentMessageId);
      const defaults = await agentChangeNow();
      if (anchor !== undefined) {
        const parent = await harness.conversation(
          toConversationId(anchor.conversationId),
          context,
        );
        if (parent !== undefined) {
          // Keep the parent's history/worktree while applying the latest default model so a newly
          // opened topic picks up changes made via "set default" instead of the parent's old model.
          const forked = await forkAt(
            parent,
            anchor.entryId,
            { model: defaults.model, thinkingLevel: defaults.thinkingLevel },
            context,
          );
          await recordThread(
            harness,
            context,
            threadKey,
            idNumber(forked.id),
            idNumber(parent.id),
            surfaceId,
            options.title,
          );
          rememberSurface(idNumber(forked.id), surfaceId);
          console.log(`[agent] forked conversation ${forked.id} from ${parent.id} at entry ${anchor.entryId}`);
          return forked;
        }
      }
      // Standalone new topic with no indexed parent entry: create a fresh conversation under the
      // same surface/project/cwd with the latest default model instead of reusing the group chat.
      const parent = await conversationFor(surfaceId);
      const parentId = idNumber(parent.id);
      const projectId = await projectOf(harness, context, parentId).catch((error: unknown) => {
        logError("harness", "could not read project for new topic", error);
        return undefined;
      });
      const cwd = await cwdOf(parentId).catch((error: unknown) => {
        logError("harness", "could not resolve cwd for new topic", error);
        return undefined;
      });
      const created = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: cwd === undefined ? defaults : { ...defaults, cwd } },
        context,
      );
      const nextId = idNumber(created.id);
      if (projectId !== undefined) await bindProject(harness, context, nextId, projectId);
      await recordThread(harness, context, threadKey, nextId, parentId, surfaceId, options.title);
      rememberSurface(nextId, surfaceId);
      log("agent", "created standalone topic conversation", { conversationId: nextId, parentId, surfaceId, model: defaults.model });
      return created;
    }
    return conversationFor(surfaceId);
  }

  async function recordMessageFor(
    messageId: string,
    conversation: Conversation,
    entryId: number,
  ): Promise<void> {
    await recordMessage(harness, context, messageId, idNumber(conversation.id), entryId);
  }

  async function turnSteps(conversation: Conversation, from: number, to: number): Promise<ToolStep[]> {
    const page = await conversation.entries(
      { minEntryId: toEntryId(from), maxEntryId: toEntryId(to), order: "ascending" },
      200,
      undefined,
      context,
    );
    const calls = new Map<string, { name: string; hint: string }>();
    const steps: ToolStep[] = [];
    for (const entry of page.items) {
      const messages = (entry.model ?? []) as unknown as Array<Record<string, unknown>>;
      for (const message of messages) {
        const role = message["role"];
        const content = message["content"];
        if (role === "assistant" && Array.isArray(content)) {
          for (const part of content as Array<Record<string, unknown>>) {
            if (part["type"] === "toolCall" && typeof part["id"] === "string" && typeof part["name"] === "string") {
              const args = part["arguments"] ?? part["input"];
              calls.set(part["id"], { name: part["name"], hint: stepHint(part["name"], args) });
            }
          }
        } else if (role === "toolResult") {
          // A tool result is a message of its own: { role: "toolResult", toolName, content }.
          const callId = typeof message["toolCallId"] === "string" ? message["toolCallId"] : "";
          const body = Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
          const text = body
            .filter((item) => item["type"] === "text" && typeof item["text"] === "string")
            .map((item) => String(item["text"]))
            .join("")
            .replace(/\s+/g, " ")
            .trim();
          const called = calls.get(callId);
          const name = typeof message["toolName"] === "string" ? message["toolName"] : (called?.name ?? "tool");
          steps.push({
            name,
            ok: message["isError"] !== true,
            hint: called === undefined ? stepHint(name, undefined) : called.hint,
            preview: text.slice(0, 240),
          });
        }
      }
    }
    return steps;
  }

  async function answerText(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<string> {
    return conversation.commit((tx) => answerTextInTx(tx, conversation.id, answerId, fromId), context);
  }

  async function answerBlocks(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<AnswerBlock[]> {
    return conversation.commit((tx) => answerBlocksInTx(tx, conversation.id, answerId, fromId), context);
  }

  return { surfaceOf, attachSurface, turnPage, conversationForThread, recordMessage: recordMessageFor, turnSteps, answerText, answerBlocks };
}

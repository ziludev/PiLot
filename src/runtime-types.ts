import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Conversation, type EntryId, type Harness } from "@earendil-works/pi-durable";
import type { Toolbox } from "./toolbox/client.ts";
import type { ReclaimResult } from "./git/worktree.ts";
import type { StrayRow } from "./core/stray.ts";
import type { ExtensionRow } from "./extensions/extensions-admin.ts";
import type {
  ProjectWorkflow,
  Project,
  AddProjectResult,
  RemoveProjectResult,
} from "./runtime/projects.ts";
import type { AnswerBlock } from "./core/answer.ts";
import type { ToolStep } from "./core/details.ts";
import type { BudgetCheck } from "./runtime/budget.ts";
import type { McpRuntime } from "./extensions/mcp.ts";
import type { Note } from "./extensions/memory.ts";
import type { CurateResult, Suggestion } from "./runtime/curator.ts";

export const context = BACKGROUND_CONTEXT;

export const ChatsToken = defineDoc<{ chats: Record<string, number> }>({
  kind: "app.chats",
  version: 1,
  scope: "session",
  initial: () => ({ chats: {} }),
  checkpointWhen: () => false,
});

/** What naming a chat's branch answered: what it did, or what stopped it. */
export type BranchNameResult = {
  status: "renamed" | "attached" | "unchanged" | "invalid" | "pushed" | "exists" | "dirty" | "missing" | "base" | "error";
  branch: string;
  message?: string;
};

/**
 * Narrow host lookup passed explicitly at extension assembly time.
 * Replaces the former process-global `runtime-ref.ts` singleton so extensions
 * never reach around the assembly boundary on their own.
 */
export type ExtensionHost = {
  getHarness(): Harness | undefined;
  getSessionContext(): Context | undefined;
  getRuntime(): AgentRuntime | undefined;
};

export type ConversationService = {
  conversationFor(surfaceId: string): Promise<Conversation>;
  /** Maps a conversation back to its surface, so approvals and reminders can route. */
  attachSurface(conversationId: number): Promise<void>;
  /** Creates a fresh conversation for a surface (client "new chat"). */
  newConversation(surfaceId: string, projectId?: string, base?: string, branch?: string): Promise<Conversation>;
  /**
   * Turn the page a finished turn asked for: a new conversation on the same project and checkout,
   * with the note that was written as its first context. `undefined` when nothing was asked.
   */
  turnPage(conversationId: number): Promise<number | undefined>;
  /**
   * The text of one run. Pass `fromId` (the entry the run started at) to get every text block of
   * the run; without it only the final answer entry is read. See src/core/answer.ts.
   */
  answerText(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<string>;
  /** The same run as blocks, each with the tool calls it was followed by, for composing a card. */
  answerBlocks(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<AnswerBlock[]>;
  /** Tool calls of one run, in order, with short output previews. */
  turnSteps(conversation: Conversation, from: number, to: number): Promise<ToolStep[]>;
};

export type ProjectService = {
  /** Drops checkouts whose conversation is gone, keeping anything not already merged. */
  reclaimOrphans(idleDays?: number): Promise<ReclaimResult>;
  /**
   * Makes sure a chat has a checkout and answers where it is. A sweep can drop an idle
   * checkout under a live chat, so anything that hands a directory to the agent asks here.
   */
  ensureCheckout(conversationId: number): Promise<string | undefined>;
  /** A chat's checkout when it is not the directory its id names: an adopted stray. */
  checkoutDir(conversationId: number): Promise<string | undefined>;
  /** The branch a chat works on, as a person named it; empty when it keeps the default. */
  branchOf(conversationId: number): Promise<string | undefined>;
  /**
   * Names the branch a chat works on. A branch nobody pushed may be renamed in place;
   * one that is already on a remote may only be attached, because a rename would fork
   * a name that pipelines and reviewers know.
   */
  setBranchName(conversationId: number, branch: string): Promise<BranchNameResult>;
  /** Checkouts left in .worktrees/, with what the base already has and what it does not. */
  strays(projectId?: string): Promise<StrayRow[]>;
  /**
   * A new conversation working in a checkout that already exists, on the branch it
   * already holds. The old directory and the old branch stay where they are: the point
   * is to keep using work that a lost session left behind, not to recreate it.
   */
  adoptWorktree(
    surfaceId: string,
    projectId: string | undefined,
    dir: string,
  ): Promise<{ conversation: Conversation; dir: string; branch: string } | { error: string }>;
  /** Compare/merge base for a conversation, defaulting to the project's HEAD. */
  baseBranchOf(conversationId: number): Promise<string>;
  /** The branches this chat's work walks between (提测 target, release target, rounds). */
  workflowOf(conversationId: number): Promise<ProjectWorkflow>;
  setWorkflow(projectId: string, patch: Partial<ProjectWorkflow>): Promise<ProjectWorkflow>;
  originBranchOf(conversationId: number): Promise<string | undefined>;
  setBaseBranch(conversationId: number, branch: string): Promise<void>;
  projects(): Promise<Project[]>;
  /** Moves an existing chat into another project's worktree, keeping the transcript. */
  switchProject(
    conversationId: number,
    query: string,
    base?: string,
  ): Promise<{ project: Project; dir: string; branch: string } | { error: string; candidates: string[] }>;
  addProject(path: string): Promise<AddProjectResult>;
  removeProject(projectId: string): Promise<RemoveProjectResult>;
  /** The directory a chat actually works in: its worktree, or the project itself. */
  cwdOf(conversationId: number): Promise<string>;
  /** The repository root a conversation works in, for merge and project-scoped diffs. */
  projectPathOf(conversationId: number): Promise<string>;
  projectOfConversation(conversationId: number): Promise<string | undefined>;
};

export type ThreadService = {
  /** conversationId -> its thread (topic), so the client can nest forks under their chat. */
  threads(): Promise<Record<string, { key: string; parent?: number; surfaceId?: string }>>;
  /** The surface a conversation belongs to, for rename/archive/cleanup by chat id. */
  surfaceOf(conversationId: number): Promise<string | undefined>;
  /** Reply/thread conversation: forked at the answered message, or the chat itself. */
  conversationForThread(
    surfaceId: string,
    options: { threadKey?: string; parentMessageId?: string; title?: string },
  ): Promise<Conversation>;
  recordMessage(messageId: string, conversation: Conversation, entryId: number): Promise<void>;
};

export type ModelService = {
  models: () => Array<{
    provider: string;
    providerName: string;
    id: string;
    name: string;
    reasoning: boolean;
    contextWindow: number;
    maxTokens: number;
    cost: { input: number; output: number };
    thinkingLevels: string[];
  }>;
  defaultModel(): Promise<{ provider: string; modelId: string; thinkingLevel?: string } | undefined>;
  setDefaultModel(input: { provider: string; modelId: string; thinkingLevel?: string }): Promise<void>;
  setModel(
    conversation: Conversation,
    model: { provider: string; modelId: string; thinkingLevel?: string },
  ): Promise<void>;
};

export type MemoryService = {
  curateMemory(hours?: number): Promise<CurateResult>;
  applyMemorySuggestions(accepted: Suggestion[]): Promise<{ added: number; skipped: number }>;
  memories(conversation: Conversation): Promise<{ global: Note[]; chat: Note[] }>;
};

export type RuntimeAdminService = {
  /** Every extension installed, with this chat's view of which are on. */
  extensions(conversationId: number): Promise<ExtensionRow[]>;
  /** Turns one extension on or off for one chat, which changes what the model sees. */
  setExtension(conversationId: number, name: string, enabled: boolean): Promise<{ status: "ok" | "unknown" | "fixed"; extensions: ExtensionRow[] }>;
  budget(surfaceId: string): Promise<BudgetCheck>;
  usageCalendar(days: number): Promise<Array<{ date: string; cost: number; tokens: number }>>;
  approvalWaits(conversationId: number): Promise<Array<{ start: number; end: number; tool: string }>>;
  /** "Allow this risk class for the rest of the conversation". */
  grantSession: (conversationId: number, key: string) => Promise<void>;
  mcp: McpRuntime;
  close(): Promise<void>;
};

export type AgentRuntime = {
  harness: Harness;
  /** The Go service behind `bash`/`read`/`write`/`edit`; the agent does not start without it. */
  toolbox: Toolbox;
} & ConversationService &
  ProjectService &
  ThreadService &
  ModelService &
  MemoryService &
  RuntimeAdminService;

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationBusy,
  defineDoc,
  defineExtension,
  Harness,
  createRegistry,
  type Conversation,
  type EntryId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { assertModelAvailable, createAgentModels, warnIfRoutingGroup } from "./models.ts";
import { deferredExtension } from "./deferred.ts";
import { codemodeExtension } from "./codemode.ts";
import { openTelemetry } from "./telemetry.ts";
import { chooseName } from "./identity.ts";
import { titleExtension } from "./title.ts";
import { contextGuardExtension } from "./context-guard.ts";
import { snapshotExtension } from "./turn-snapshot.ts";
import { stallExtension } from "./stall.ts";
import { batchingExtension } from "./batching.ts";
import { rulesExtension } from "./rules.ts";
import { ledgerExtension } from "./ledger.ts";
import { HandoffDoc, handoffExtension, takeRequest } from "./handoff.ts";
import { historyExtension } from "./history.ts";
import { pagesExtension } from "./pages.ts";
import { retryNoticeExtension } from "./retry-notice.ts";
import { turnLogExtension } from "./turn-log.ts";
import { alertReport, reportLine } from "./alerts.ts";
import { retryPolicy } from "./availability.ts";
import { notify } from "./channel.ts";
import { ChatMemory, GlobalMemory, memoryExtension, type Note } from "./memory.ts";
import { ChatPolicy, memoryOwnerOf } from "./access.ts";
import { stepHint, type ToolStep } from "./details.ts";
import { answerBlocksInTx, answerTextInTx, type AnswerBlock } from "./answer.ts";
import { reminderExtension } from "./reminders.ts";
import { routineExtension } from "./routines.ts";
import { guardExtension } from "./approval.ts";
import { contractExtension } from "./contract.ts";
import { diagnosticsExtension } from "./diagnostics.ts";
import { larkExtension } from "./lark-tools.ts";
import { skillsExtension } from "./skills.ts";
import { subagentExtension } from "./subagents.ts";
import { projectExtension } from "./project-tools.ts";
import { doneExtension } from "./done.ts";
import { DailyDigest } from "./digest.ts";
import { UsageSampler, UsageDays, sampleUsage, usageCalendar } from "./usage-days.ts";
import { applySuggestions, curateMemory } from "./curator.ts";
import { connectMcp, type McpRuntime } from "./mcp.ts";
import { personalExtension } from "./personal.ts";
import { checkBudget, type BudgetCheck } from "./budget.ts";
import { rememberSurface } from "./channel.ts";
import { note } from "./notes.ts";
import { setWaitRecorder } from "./approvals.ts";
import { grantSession, loadGrants } from "./grants.ts";
import { setRuntimeRef } from "./runtime-ref.ts";
import { log, logError } from "./log.ts";
import { acquireStorageLock } from "./storage-lock.ts";
import { startToolbox, codingToolsFromToolbox } from "./toolbox/index.ts";
import { instrumentRegistry, traceExtension } from "./tracing.ts";
import type { Toolbox } from "./toolbox/client.ts";
import { ensureRepo } from "./changes.ts";
import { chatBranchOf, setChatBranch, workflowOf, setWorkflow, type ProjectWorkflow } from "./projects.ts";
import { listExtensions, setExtension, type ExtensionRow } from "./extensions-admin.ts";
import { workflowExtension } from "./workflow.ts";
import { liveConversationIds } from "./conversations.ts";
import {
  attachBranch,
  branchNameOK,
  ensureWorktree,
  isPushed,
  localBranchExists,
  reclaimWorktrees,
  renameWorktreeBranch,
  type ReclaimResult,
} from "./worktree.ts";
import { adoptTarget, listStrays, type StrayRow } from "./stray.ts";
import { gitBranchOf } from "./git-info.ts";
import {
  addProject,
  baseOf,
  bindProject,
  originOf,
  setOrigin,
  ensureBuiltinProject,
  listProjects,
  prepareProject,
  removeProject,
  projectOf,
  setBase,
  type AddProjectResult,
  type RemoveProjectResult,
  type Project,
} from "./projects.ts";
import { setHarnessRef, setSessionContext } from "./runtime-ref.ts";
import {
  forkAt,
  lookupMessage,
  lookupThread,
  recordMessage,
  recordThread,
  threadIndex,
} from "./threads.ts";
import { config } from "./config.ts";
import { compactionPolicy } from "./compaction.ts";

export const context = BACKGROUND_CONTEXT;
/** chat surface id (Feishu chat_id, "cli", ...) -> conversation id. Session-scoped, so it survives restarts. */
/** How long each approval made a run wait, so the turn timeline can show it. */
const ApprovalWaits = defineDoc<{
  waits: Array<{ conversationId: number; tool: string; start: number; end: number }>;
}>({
  kind: "app.approval-waits",
  version: 1,
  scope: "session",
  initial: () => ({ waits: [] }),
  checkpointWhen: () => false,
});

/** Host default model, so "设为默认" survives restarts without editing .env. */
const DefaultModel = defineDoc<{ provider: string; modelId: string; thinkingLevel?: string }>({
  kind: "app.default-model",
  version: 1,
  scope: "session",
  initial: () => ({ provider: "", modelId: "" }),
  checkpointWhen: () => false,
});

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

export type AgentRuntime = {
  harness: Harness;
  /** The Go service behind `bash`/`read`/`write`/`edit`; the agent does not start without it. */
  toolbox: Toolbox;
  conversationFor(surfaceId: string): Promise<Conversation>;
  /** Maps a conversation back to its surface, so approvals and reminders can route. */
  attachSurface(conversationId: number): Promise<void>;
  /** Drops checkouts whose conversation is gone, keeping anything not already merged. */
  reclaimOrphans(idleDays?: number): Promise<ReclaimResult>;
  /**
   * Makes sure a chat has a checkout and answers where it is. A sweep can drop an idle
   * checkout under a live chat, so anything that hands a directory to the agent asks here.
   */
  ensureCheckout(conversationId: number): Promise<string | undefined>;
  /** A chat's checkout when it is not the directory its id names: an adopted stray. */
  checkoutDir(conversationId: number): Promise<string | undefined>;
  /** Creates a fresh conversation for a surface (client "new chat"). */
  newConversation(surfaceId: string, projectId?: string, base?: string, branch?: string): Promise<Conversation>;
  /** The branch a chat works on, as a person named it; empty when it keeps the default. */
  branchOf(conversationId: number): Promise<string | undefined>;
  /**
   * Names the branch a chat works on. A branch nobody pushed may be renamed in place;
   * one that is already on a remote may only be attached, because a rename would fork
   * a name that pipelines and reviewers know.
   */
  setBranchName(conversationId: number, branch: string): Promise<BranchNameResult>;
  /** Every extension installed, with this chat's view of which are on. */
  extensions(conversationId: number): Promise<ExtensionRow[]>;
  /** Turns one extension on or off for one chat, which changes what the model sees. */
  setExtension(conversationId: number, name: string, enabled: boolean): Promise<{ status: "ok" | "unknown" | "fixed"; extensions: ExtensionRow[] }>;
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
  /** The repository root a conversation works in, for merge and project-scoped diffs. */
  projectPathOf(conversationId: number): Promise<string>;
  projectOfConversation(conversationId: number): Promise<string | undefined>;
  /** conversationId -> its thread (topic), so the client can nest forks under their chat. */
  threads(): Promise<Record<string, { key: string; parent?: number; surfaceId?: string }>>;
  /** The surface a conversation belongs to, for rename/archive/cleanup by chat id. */
  surfaceOf(conversationId: number): Promise<string | undefined>;
  /**
   * Turn the page a finished turn asked for: a new conversation on the same project and checkout,
   * with the note that was written as its first context. `undefined` when nothing was asked.
   */
  turnPage(conversationId: number): Promise<number | undefined>;
  /** Reply/thread conversation: forked at the answered message, or the chat itself. */
  conversationForThread(
    surfaceId: string,
    options: { threadKey?: string; parentMessageId?: string; title?: string },
  ): Promise<Conversation>;
  recordMessage(messageId: string, conversation: Conversation, entryId: number): Promise<void>;
  /**
   * The text of one run. Pass `fromId` (the entry the run started at) to get every text block of
   * the run; without it only the final answer entry is read. See src/answer.ts.
   */
  answerText(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<string>;
  /** The same run as blocks, each with the tool calls it was followed by, for composing a card. */
  answerBlocks(conversation: Conversation, answerId: EntryId, fromId?: EntryId): Promise<AnswerBlock[]>;
  /** Tool calls of one run, in order, with short output previews. */
  turnSteps(conversation: Conversation, from: number, to: number): Promise<ToolStep[]>;
  budget(surfaceId: string): Promise<BudgetCheck>;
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
  usageCalendar(days: number): Promise<Array<{ date: string; cost: number; tokens: number }>>;
  approvalWaits(conversationId: number): Promise<Array<{ start: number; end: number; tool: string }>>;
  /** "Allow this risk class for the rest of the conversation". */
  grantSession: (conversationId: number, key: string) => Promise<void>;
  curateMemory(hours?: number): Promise<import("./curator.ts").CurateResult>;
  applyMemorySuggestions(
    accepted: import("./curator.ts").Suggestion[],
  ): Promise<{ added: number; skipped: number }>;
  mcp: McpRuntime;
  memories(conversation: Conversation): Promise<{ global: Note[]; chat: Note[] }>;
  close(): Promise<void>;
};

export async function openRuntime(options: { workspace?: string } = {}): Promise<AgentRuntime> {
  const workspace = options.workspace ?? config.workspace;
  await mkdir(workspace, { recursive: true });
  // A repo in the workspace makes every edit reviewable and revertible from the client.
  if ((process.env.AGENT_WORKSPACE_GIT ?? "auto") !== "off") await ensureRepo(workspace);
  await mkdir(dirname(config.dbPath), { recursive: true });

  // Fail loudly instead of corrupting a running session.
  acquireStorageLock(config.dbPath);

  const models = await createAgentModels();
  assertModelAvailable(models);
  warnIfRoutingGroup();

  const mcp = await connectMcp(
    config.mcpConfig.startsWith("/") ? config.mcpConfig : `${process.cwd()}/${config.mcpConfig}`,
    workspace,
  );

  // The coding tools live in another process, so this is the one boot step that can fail before a
  // turn runs. It is reported once and never falls back: a toolbox that cannot answer aborts the
  // boot rather than halving a turn between Go and Node.
  const toolbox = await startToolbox();

  // Before the first install: every tool, including MCP's, becomes a span of the turn that called it.
  const registry = createRegistry();
  instrumentRegistry(registry);
  registry.install(traceExtension);
  registry.install(codingToolsFromToolbox(toolbox));
  registry.install(personalExtension);
  registry.install(larkExtension);
  registry.install(skillsExtension);
  registry.install(memoryExtension);
  registry.install(reminderExtension);
  registry.install(routineExtension);
  registry.install(guardExtension);
  // 契约先行：只有设计阶段冻结了文件的子会话才真的会拦，普通会话无感。
  registry.install(contractExtension);
  registry.install(diagnosticsExtension);
  // Deferred tools are installed but not offered; this is how the model finds them again.
  registry.install(createToolSearchExtension());
  registry.install(deferredExtension);
  registry.install(codemodeExtension);
  registry.install(titleExtension);
  registry.install(contextGuardExtension);
  registry.install(snapshotExtension);
  registry.install(stallExtension);
  registry.install(batchingExtension);
  registry.install(rulesExtension);
  registry.install(ledgerExtension);
  registry.install(handoffExtension);
  registry.install(historyExtension);
  registry.install(pagesExtension);
  registry.install(retryNoticeExtension);
  registry.install(turnLogExtension);
  registry.install(subagentExtension);
  registry.install(projectExtension);
  registry.install(doneExtension);
  registry.install(workflowExtension);
  registry.install(defineExtension({ name: "usage-sampler", tasks: [UsageSampler] }));
  registry.install(defineExtension({ name: "digest", tasks: [DailyDigest] }));
  if (mcp.extension !== undefined) registry.install(mcp.extension);

  // Spans into their own file: `durable trace` reads it read-only while the agent runs.
  const telemetry = await openTelemetry(config.dbPath);
  const harness = await Harness.open(
    await openNodeSqliteStorage(config.dbPath),
    {
      models,
      ...(telemetry === undefined ? {} : { telemetry }),
      registry,
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
      settings: {
        // The harness's own three tries are fourteen seconds of patience, which a provider asking for
        // five minutes outlasts. `retryPolicy()` waits two, four, eight … up to five minutes each, for
        // about sixteen minutes in all, and `availability.ts` says what the chat hears meanwhile.
        retry: retryPolicy(),
        // `keepRecentTokens` decides how much of the conversation survives a compaction verbatim,
        // and it is what every round of every turn re-reads: at the 20k default a request carried
        // ~26k tokens and a 40-round turn cost ~1M. 10k keeps the last few turns in full and pushes
        // the rest into the summary. The trigger itself is capped by `compactionPolicy`.
        compaction: compactionPolicy(
          models.getModel(config.model.provider, config.model.modelId)?.contextWindow ?? 0,
        ),
        toolExecution: "parallel",
        // Only when set: the provider's own timeouts/retries stay the default otherwise.
        ...(config.stream.timeoutMs > 0 || config.stream.maxRetries > 0
          ? {
              stream: {
                ...(config.stream.timeoutMs > 0 ? { timeoutMs: config.stream.timeoutMs } : {}),
                ...(config.stream.maxRetries > 0 ? { maxRetries: config.stream.maxRetries } : {}),
              },
            }
          : {}),
      },
      onReport: (report) => {
        // Hook/tool/listener failures never throw into the harness, so log them here.
        // Timestamped: doctor treats an error older than a day as history, not a problem.
        console.error(reportLine(report));
        // A failure that keeps the assistant from working goes to the chat too: a silent break looks
        // like an idle assistant, and the owner finds out by waiting for nothing.
        void alertReport(report, notify, config.feishu.allowedChatIds[0]);
      },
    },
    context,
  );
  harness.resume();
  // One cheap call, once in the life of the storage: the agent picks the name it answers to.
  await chooseName(harness, models, context).catch((error: unknown) => logError("identity", "name choice failed", error));
  setHarnessRef(harness);
  setSessionContext(context);
  // Session grants are read by the guard on every tool call: load them once at boot.
  await loadGrants(harness, context).catch((error) => logError("approval", "could not load grants", error));

  // An approval blocks a run; those seconds belong to the turn, not to nowhere.
  setWaitRecorder((wait) => {
    if (wait.conversationId === undefined) return;
    void harness
      .commit(async (tx) => {
        const doc = await tx.doc(ApprovalWaits);
        doc.waits.push({ conversationId: wait.conversationId!, tool: wait.tool, start: wait.start, end: wait.end });
        if (doc.waits.length > 200) doc.waits.splice(0, doc.waits.length - 200);
      }, context)
      .catch(() => {});
  });

  // Keep one sampler alive: it turns cumulative usage into per-day history.
  const root = await harness.root(context);
  const inspection = await harness.inspect(context);
  if (!inspection.tasks.some((task) => task.record.kind === "app.usage-sampler")) {
    await root.commit(async (tx) => {
      await tx.createTask(UsageSampler, null, { ownership: { kind: "conversation" }, background: true });
      return undefined;
    }, context);
    log("usage", "sampler started");
  }

  // One digest, alive for the life of the storage: it sleeps until AGENT_DIGEST_AT on its own.
  if (!inspection.tasks.some((task) => task.record.kind === "app.digest")) {
    await root.commit(async (tx) => {
      await tx.createTask(DailyDigest, null, { ownership: { kind: "conversation" }, background: true });
      return undefined;
    }, context);
    log("digest", "morning digest scheduled", { at: config.digestAt });
  }

  const builtin = await ensureBuiltinProject(harness, context, workspace);
  // Keep .worktrees out of every project's git status (idempotent).
  for (const project of await listProjects(harness, context)) await prepareProject(project.path);

  /**
   * What a new conversation starts from.
   *
   * Read when the chat is created, not when the process started. The default model is a button in
   * the app; a value captured at boot meant a chat created after the switch still asked for the
   * old model — and 404'd on a model that had since been renamed away.
   */
  async function agentChangeNow(): Promise<{
    model: { provider: string; modelId: string };
    thinkingLevel: typeof config.thinkingLevel;
    cwd: string;
    maxTurns: number;
  }> {
    const stored = await harness.snapshot(DefaultModel, context).catch(() => undefined);
    return {
      model: {
        provider: stored?.provider ?? config.model.provider,
        modelId: stored?.modelId ?? config.model.modelId,
      },
      thinkingLevel: (stored?.thinkingLevel ?? config.thinkingLevel) as typeof config.thinkingLevel,
      cwd: workspace,
      maxTurns: config.maxTurns,
    };
  }

  /**
   * Makes sure a chat has a checkout, and answers where it is. An adopted stray keeps
   * the directory it was found under: as long as that is still there, it stays the
   * chat's, and recreating a `conv-N` worktree beside it would strand its work.
   */
  async function ensureCheckout(conversationId: number): Promise<string | undefined> {
    if (config.worktree === "off") return undefined;
    const projectPath = await projectPathOf(conversationId);
    const current = await cwdOf(conversationId);
    if (current !== projectPath && existsSync(join(current, ".git"))) return current;
    const made = await ensureWorktree(projectPath, conversationId, undefined, await branchOf(conversationId));
    if (made.status !== "ok") return undefined;
    const conversation = await harness.conversation(conversationId as never, context).catch(() => undefined);
    await conversation?.configure({ cwd: made.dir }, context).catch(() => {});
    return made.dir;
  }

  /** A chat's checkout when it is not the directory its id names: an adopted stray. */
  async function checkoutDir(conversationId: number): Promise<string | undefined> {
    const projectPath = await projectPathOf(conversationId);
    const current = await cwdOf(conversationId);
    if (current === projectPath || !existsSync(join(current, ".git"))) return undefined;
    return current;
  }

  async function conversationFor(surfaceId: string): Promise<Conversation> {
    const mapping = await harness.snapshot(ChatsToken, context);
    const known = mapping?.chats[surfaceId];
    if (known !== undefined) {
      const existing = await harness.conversation(
        known as unknown as Parameters<typeof harness.conversation>[0],
        context,
      );
      if (existing !== undefined) {
        await ensureCheckout(existing.id as unknown as number);
        rememberSurface(existing.id as unknown as number, surfaceId);
        return existing;
      }
    }
    const created = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: await agentChangeNow() },
      context,
    );

    await bindProject(harness, context, created.id as unknown as number, builtin.id);
    // Each conversation works in its own worktree so parallel sessions never fight
    // over the same files. The id only exists after creation, so cwd follows in a
    // second commit; without git this stays the shared workspace.
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(builtin.path, created.id as unknown as number);
      if (worktree.status === "ok") await created.configure({ cwd: worktree.dir }, context);
      else if (worktree.status === "error") log("worktree", "chat has no isolation", { conversationId: created.id, message: worktree.message });
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = created.id as unknown as number;
    }, context);
    rememberSurface(created.id as unknown as number, surfaceId);
    console.log(`[agent] new conversation ${created.id} for surface ${surfaceId}`);
    return created;
  }

  async function newConversation(surfaceId: string, projectId?: string, base?: string, branch?: string): Promise<Conversation> {
    const projects = await listProjects(harness, context);
    const project = projects.find((entry) => entry.id === projectId) ?? builtin;
    await prepareProject(project.path);
    const created = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { ...(await agentChangeNow()), cwd: project.path },
      },
      context,
    );
    await bindProject(harness, context, created.id as unknown as number, project.id);
    // The fork point is recorded even when the caller did not choose one, so a later
    // base change can say "that branch has commits this chat never touched".
    const origin = base ?? (await gitBranchOf(project.path)) ?? "HEAD";
    await setOrigin(harness, context, created.id as unknown as number, origin);
    if (branch !== undefined && branch.length > 0) {
      await setChatBranch(harness, context, created.id as unknown as number, branch);
    }
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(project.path, created.id as unknown as number, base, branch);
      if (worktree.status === "ok") await created.configure({ cwd: worktree.dir }, context);
      else if (worktree.status === "error") log("worktree", "chat has no isolation", { conversationId: created.id, message: worktree.message });
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = created.id as unknown as number;
    }, context);
    rememberSurface(created.id as unknown as number, surfaceId);
    log("agent", "new conversation", { surfaceId, conversationId: created.id as unknown as number });
    return created;
  }

  async function baseBranchOf(conversationId: number): Promise<string> {
    const explicit = await baseOf(harness, context, conversationId);
    if (explicit !== undefined) return explicit;
    const path = await projectPathOf(conversationId);
    return (await gitBranchOf(path)) || "HEAD";
  }

  async function workflowFor(conversationId: number): Promise<ProjectWorkflow> {
    const projectId = await projectOf(harness, context, conversationId);
    if (projectId === undefined) return workflowOf(harness, context, "");
    return await workflowOf(harness, context, projectId);
  }

  async function originBranchOf(conversationId: number): Promise<string | undefined> {
    return originOf(harness, context, conversationId);
  }

  /** The directory a chat actually works in: its worktree, or the project itself. */
  async function cwdOf(conversationId: number): Promise<string> {
    const conversation = await harness.conversation(conversationId as never, context).catch(() => undefined);
    const agent = conversation === undefined ? undefined : await conversation.agent(context).catch(() => undefined);
    if (agent?.cwd !== undefined && agent.cwd.length > 0) return agent.cwd;
    return projectPathOf(conversationId);
  }

  async function extensions(conversationId: number): Promise<ExtensionRow[]> {
    return listExtensions(harness, registry, context, conversationId);
  }

  async function setExtensionForChat(conversationId: number, name: string, enabled: boolean) {
    return setExtension(harness, registry, context, conversationId, name, enabled);
  }

  async function branchOf(conversationId: number): Promise<string | undefined> {
    return chatBranchOf(harness, context, conversationId);
  }

  /**
   * Names the branch a chat works on, and moves the checkout with it. Nothing is
   * forced: a pushed branch, a dirty checkout and a name that is taken all answer
   * instead of acting, and the caller says which one stopped it.
   */
  async function setBranchName(conversationId: number, branch: string): Promise<BranchNameResult> {
    const worktree = await cwdOf(conversationId);
    const projectPath = await projectPathOf(conversationId);
    if (!(await branchNameOK(projectPath, branch))) return { status: "invalid", branch };
    const current = (await gitBranchOf(worktree)).trim();
    const named = await chatBranchOf(harness, context, conversationId);
    const from = current.length > 0 ? current : (named ?? "");
    if (from === branch) {
      await setChatBranch(harness, context, conversationId, branch);
      return { status: "unchanged", branch };
    }
    // A branch that exists locally is attached rather than renamed into: that is how
    // one requirement's branch reaches a second project's checkout.
    const exists = await localBranchExists(projectPath, branch);
    if (exists) {
      // The base branch is already checked out in the main tree: attaching would either
      // be refused by git or leave this chat committing straight onto the base.
      const base = (await gitBranchOf(projectPath)).trim();
      const attached = await attachBranch(worktree, branch, base.length > 0 ? base : undefined);
      if (attached.status !== "ok") return { status: attached.status, branch, message: attached.message };
      await setChatBranch(harness, context, conversationId, branch);
      log("agent", "branch attached", { conversationId, branch });
      return { status: "attached", branch };
    }
    if (await isPushed(projectPath, from)) return { status: "pushed", branch: from };
    const renamed = await renameWorktreeBranch(worktree, from, branch);
    if (renamed.status !== "renamed") return { status: renamed.status, branch, message: "message" in renamed ? renamed.message : undefined };
    await setChatBranch(harness, context, conversationId, branch);
    log("agent", "branch renamed", { conversationId, from, to: branch });
    return { status: "renamed", branch };
  }

  async function setBaseBranch(conversationId: number, branch: string): Promise<void> {
    await setBase(harness, context, conversationId, branch);
    log("agent", "compare base changed", { conversationId, branch });
  }

  /**
   * Re-points a live conversation at another repo. The transcript stays: Feishu has one
   * conversation per group, so "修一下 example-service" must not throw away what was said.
   */
  async function switchProject(
    conversationId: number,
    query: string,
    base?: string,
  ): Promise<{ project: Project; dir: string; branch: string } | { error: string; candidates: string[] }> {
    const projects = await listProjects(harness, context);
    const needle = query.trim().toLowerCase();
    const matched = projects.filter(
      (project) =>
        project.id === query ||
        project.name.toLowerCase() === needle ||
        project.name.toLowerCase().includes(needle) ||
        project.path.toLowerCase().includes(needle),
    );
    const names = projects.map((project) => `${project.name} (${project.id})`);
    if (matched.length === 0) return { error: `没有匹配的项目：${query}`, candidates: names };
    if (matched.length > 1) return { error: `匹配到多个项目：${matched.map((m) => m.name).join(", ")}`, candidates: names };
    const project = matched[0]!;

    await prepareProject(project.path);
    const conversation = await harness.conversation(conversationId as never, context);
    if (conversation === undefined) return { error: "会话不存在", candidates: names };

    await bindProject(harness, context, conversationId, project.id);
    const origin = base ?? (await gitBranchOf(project.path)) ?? "HEAD";
    await setOrigin(harness, context, conversationId, origin);

    // Move the cwd first, then the worktree: a failed checkout must not leave the chat
    // pointing at a directory that does not exist.
    let dir = project.path;
    let branch = origin;
    await conversation.configure({ cwd: project.path }, context).catch(() => {});
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(project.path, conversationId, base);
      if (worktree.status === "ok") {
        dir = worktree.dir;
        branch = worktree.branch;
        await conversation.configure({ cwd: worktree.dir }, context).catch(() => {});
      } else if (worktree.status === "error") {
        log("worktree", "chat has no isolation", { conversationId, message: worktree.message });
      }
    }
    log("project", "conversation switched project", { conversationId, project: project.id, dir });
    return { project, dir, branch };
  }

  async function projectPathOf(conversationId: number): Promise<string> {
    const projectId = await projectOf(harness, context, conversationId);
    const projects = await listProjects(harness, context);
    return projects.find((project) => project.id === projectId)?.path ?? builtin.path;
  }

  async function surfaceOf(conversationId: number): Promise<string | undefined> {
    const mapping = await harness.snapshot(ChatsToken, context).catch(() => undefined);
    for (const [surfaceId, id] of Object.entries(mapping?.chats ?? {})) {
      if ((id as unknown as number) === conversationId) return surfaceId;
    }
    return undefined;
  }

  async function attachSurface(conversationId: number): Promise<void> {
    const mapping = await harness.snapshot(ChatsToken, context).catch(() => undefined);
    for (const [surfaceId, id] of Object.entries(mapping?.chats ?? {})) {
      if ((id as unknown as number) === conversationId) rememberSurface(conversationId, surfaceId);
    }
  }

  /**
   * Turn the page a finished turn asked for: a new conversation on the same project and in the same
   * checkout, with the note it wrote as the page's only context. The old page keeps its transcript
   * and gets one line saying where the work went; the chat's mapping moves, so the next message
   * lands on the new page.
   */
  async function turnPage(conversationId: number): Promise<number | undefined> {
    const doc = await harness.snapshot(HandoffDoc, context).catch(() => undefined);
    const asked = takeRequest(doc, conversationId);
    if (asked === undefined) return undefined;
    const surfaceId = await surfaceOf(conversationId);
    if (surfaceId === undefined) return undefined;
    const projectId = await projectOf(harness, context, conversationId).catch(() => undefined);
    // The new page works where the old one did. A fresh worktree would leave the uncommitted half
    // of the work behind, which is the one thing a handoff must not do.
    const cwd = await cwdOf(conversationId).catch(() => undefined);
    const base = await agentChangeNow();
    const created = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: cwd === undefined ? base : { ...base, cwd } },
      context,
    );
    const next = created.id as unknown as number;
    if (projectId !== undefined) await bindProject(harness, context, next, projectId);
    const branch = await chatBranchOf(harness, context, conversationId).catch(() => undefined);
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
    const previous = await harness.conversation(conversationId as never, context).catch(() => undefined);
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
          known.conversationId as unknown as Parameters<typeof harness.conversation>[0],
          context,
        );
        if (existing !== undefined) {
          await ensureCheckout(existing.id as unknown as number);
          rememberSurface(existing.id as unknown as number, surfaceId);
          // A fork made before topics were named takes one from its next message, once.
          if (options.title !== undefined && known.title === undefined) {
            await recordThread(harness, context, threadKey, known.conversationId, undefined, surfaceId, options.title).catch(
              () => undefined,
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
      if (anchor !== undefined) {
        const parent = await harness.conversation(
          anchor.conversationId as unknown as Parameters<typeof harness.conversation>[0],
          context,
        );
        if (parent !== undefined) {
          // Empty change: the fork inherits the parent's agent at the fork entry,
          // which keeps it in the same worktree as the chat it branched from.
          const forked = await forkAt(parent, anchor.entryId, {}, context);
          await recordThread(
            harness,
            context,
            threadKey,
            forked.id as unknown as number,
            parent.id as unknown as number,
            surfaceId,
            options.title,
          );
          rememberSurface(forked.id as unknown as number, surfaceId);
          console.log(`[agent] forked conversation ${forked.id} from ${parent.id} at entry ${anchor.entryId}`);
          return forked;
        }
      }
    }
    return conversationFor(surfaceId);
  }

  async function recordMessageFor(
    messageId: string,
    conversation: Conversation,
    entryId: number,
  ): Promise<void> {
    await recordMessage(harness, context, messageId, conversation.id as unknown as number, entryId);
  }

  async function turnSteps(conversation: Conversation, from: number, to: number): Promise<ToolStep[]> {
    const page = await conversation.entries(
      { minEntryId: from as unknown as EntryId, maxEntryId: to as unknown as EntryId, order: "ascending" },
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

  log("agent", `mcp: ${mcp.serverCount} servers, ${mcp.toolCount} tools`);

  /**
   * A conversation that is gone leaves its checkout behind: no code path deletes one, so
   * a reset or migrated storage quietly strands `.worktrees/conv-N`. The boot sweep is
   * the only thing that can tell the difference between "still in use" and "nobody will
   * ever open this again", and it may only drop what the base branch already has.
   */
  async function strays(projectId?: string): Promise<StrayRow[]> {
    if (config.worktree === "off") return [];
    const projects = await listProjects(harness, context);
    const project = projects.find((entry) => entry.id === projectId) ?? builtin;
    const base = (await gitBranchOf(project.path)) || "HEAD";
    // Which conversations exist is the store's answer, not the open surfaces': a chat
    // started from the client is in neither of the views the window keeps.
    const live = liveConversationIds(config.dbPath) ?? new Set<number>();
    return listStrays(project.path, base, live);
  }

  async function adoptWorktree(
    surfaceId: string,
    projectId: string | undefined,
    dir: string,
  ): Promise<{ conversation: Conversation; dir: string; branch: string } | { error: string }> {
    const projects = await listProjects(harness, context);
    const project = projects.find((entry) => entry.id === projectId) ?? builtin;
    const target = await adoptTarget(project.path, dir);
    if ("error" in target) return target;
    const created = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { ...(await agentChangeNow()), cwd: target.dir } },
      context,
    );
    await bindProject(harness, context, created.id as unknown as number, project.id);
    // The origin is the branch the checkout is on: that is what the work will be
    // compared against and merged back from.
    await setOrigin(harness, context, created.id as unknown as number, target.branch);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = created.id as unknown as number;
    }, context);
    rememberSurface(created.id as unknown as number, surfaceId);
    log("worktree", "adopted stray checkout", {
      surfaceId,
      conversationId: created.id as unknown as number,
      dir: target.dir,
      branch: target.branch,
    });
    return { conversation: created, dir: target.dir, branch: target.branch };
  }

  async function reclaimOrphans(idleDays?: number): Promise<ReclaimResult> {
    const empty: ReclaimResult = { removed: [], kept: [] };
    if (config.worktree === "off") return empty;
    // Which conversations exist is a question for the store. The Feishu chat mapping is one view of
    // it and the open surfaces are another — a conversation started from the desktop client is in
    // neither, and asking a view would call live work deleted.
    const live = liveConversationIds(config.dbPath);
    if (live === undefined) return empty;
    const busy = new Set<number>();
    const inspection = await harness.inspect(context).catch(() => undefined);
    for (const task of inspection?.tasks ?? []) {
      const convId = task.record.conversationId as unknown as number | undefined;
      if (convId !== undefined) busy.add(convId);
    }
    const effectiveIdleDays = idleDays ?? config.worktreeIdleDays;
    const removed: ReclaimResult["removed"] = [];
    const kept: ReclaimResult["kept"] = [];
    // An adopted stray keeps the directory it was found under, so its name cannot say
    // who owns it. Built once, and only when such a directory turns up.
    let owners: Map<string, number> | undefined;
    const ownerOf = async (dir: string): Promise<number | undefined> => {
      if (owners === undefined) {
        owners = new Map();
        for (const id of live) {
          const cwd = await cwdOf(id).catch(() => "");
          if (cwd.length > 0) owners.set(resolve(cwd), id);
        }
      }
      return owners.get(resolve(dir));
    };
    for (const project of await listProjects(harness, context)) {
      const result = await reclaimWorktrees(project.path, live, { idleDays: effectiveIdleDays, busy, ownerOf }).catch(() => empty);
      removed.push(...result.removed);
      kept.push(...result.kept);
    }
    return { removed, kept };
  }

  // The boot sweep only sees what a restart leaves behind: a process that stays up for
  // weeks would never reclaim a checkout that was merged in the meantime. Unref'd so the
  // timer never holds the process open.
  const sweepTimer = setInterval(() => {
    void reclaimOrphans()
      .then((result) => {
        if (result.removed.length > 0 || result.kept.length > 0) {
          log("worktree", "daily sweep", { removed: result.removed.length, kept: result.kept.length });
        }
      })
      .catch((error) => logError("worktree", "daily sweep failed", error));
  }, 24 * 3_600_000);
  sweepTimer.unref?.();

  const runtime: AgentRuntime = {
    toolbox,
    harness,
    conversationFor,
    attachSurface,
    strays,
    adoptWorktree,
    reclaimOrphans,
    ensureCheckout,
    checkoutDir,
    newConversation,
    turnPage,
    branchOf,
    setBranchName,
    extensions,
    setExtension: setExtensionForChat,
    baseBranchOf,
    workflowOf: workflowFor,
    setWorkflow: (projectId: string, patch: Partial<ProjectWorkflow>) => setWorkflow(harness, context, projectId, patch),
    originBranchOf,
    setBaseBranch,
    projects: () => listProjects(harness, context),
    switchProject,
    addProject: (path: string) => addProject(harness, context, path),
    removeProject: async (projectId: string) => {
      const result = await removeProject(harness, context, projectId);
      // The repo is gone from our list, but those chats still had it as their cwd; point
      // them at the sandbox so the next tool call does not fail on a missing directory.
      if (result.status === "removed") {
        for (const conversationId of result.movedConversations) {
          const conversation = await harness.conversation(conversationId as never, context).catch(() => undefined);
          if (conversation === undefined) continue;
          // Back to the sandbox, in its own worktree when there is one, so the chat keeps
          // its branch instead of landing on master.
          const worktree =
            config.worktree === "off" ? undefined : await ensureWorktree(builtin.path, conversationId);
          const dir = worktree !== undefined && worktree.status === "ok" ? worktree.dir : builtin.path;
          await conversation.configure({ cwd: dir }, context).catch(() => {});
        }
      }
      return result;
    },
    projectPathOf,
    projectOfConversation: (conversationId: number) => projectOf(harness, context, conversationId),
    threads: () => threadIndex(harness, context),
    surfaceOf,
    conversationForThread,
    recordMessage: recordMessageFor,
    turnSteps,
    answerText,
    answerBlocks,
    memories: async (conversation) => {
      // `/memo` in a group topic shows the group's list, not the topic's empty one.
      const policy = await harness.snapshot(ChatPolicy, conversation.id, context).catch(() => undefined);
      const owner = memoryOwnerOf(policy, conversation.id as unknown as number);
      return {
        global: (await harness.snapshot(GlobalMemory, context))?.notes ?? [],
        chat: (await harness.snapshot(ChatMemory, owner as never, context))?.notes ?? [],
      };
    },
    models: () =>
      models.getProviders().flatMap((provider) =>
        models
          .getModels(provider.id)
          .slice(0, 40)
          .map((model) => ({
            provider: provider.id,
            providerName: provider.name ?? provider.id,
            id: model.id,
            name: model.name ?? model.id,
            reasoning: model.reasoning === true,
            contextWindow: model.contextWindow ?? 0,
            maxTokens: model.maxTokens ?? 0,
            cost: { input: model.cost?.input ?? 0, output: model.cost?.output ?? 0 },
            thinkingLevels: getSupportedThinkingLevels(model) as unknown as string[],
          })),
      ),

    defaultModel: async () => {
      const stored = await harness.snapshot(DefaultModel, context);
      if (stored === undefined) return undefined;
      return { provider: stored.provider, modelId: stored.modelId, thinkingLevel: stored.thinkingLevel };
    },

    setDefaultModel: async (input) => {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(DefaultModel);
        doc.provider = input.provider;
        doc.modelId = input.modelId;
        if (input.thinkingLevel !== undefined) doc.thinkingLevel = input.thinkingLevel;
      }, context);
      log("agent", "default model updated", input);
    },
    setModel: (conversation, model) =>
      conversation.configure(
        {
          model: { provider: model.provider, modelId: model.modelId },
          ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel as never }),
        },
        context,
      ),
    curateMemory: (hours) => curateMemory(harness, models, context, { hours }),
    applyMemorySuggestions: (accepted) => applySuggestions(harness, context, accepted),
    grantSession: (conversationId: number, key: string) => grantSession(harness, context, conversationId, key),
    approvalWaits: async (conversationId) => {
      const doc = await harness.snapshot(ApprovalWaits, context);
      return (doc?.waits ?? [])
        .filter((wait) => wait.conversationId === conversationId)
        .slice(-50)
        .map((wait) => ({ start: wait.start, end: wait.end, tool: wait.tool }));
    },
    usageCalendar: async (days) => {
      // Sample first: the background sampler only runs every 10 minutes.
      await sampleUsage(harness, context).catch(() => {});
      return usageCalendar(
        (ctx) => harness.snapshot(UsageDays, ctx) as Promise<
          | {
              days: Record<string, never>;
              baseline?: { cost: number; tokens: number; input: number; output: number };
            }
          | undefined
        >,
        context,
        days,
      );
    },
    // Budget is session-wide: one owner, one daily allowance.
    budget: (_surfaceId: string) => checkBudget(harness, context, config.dailyBudgetUsd),
    close: async () => {
      await harness.close(context);
      // After the harness settles, so no tool call is still waiting on the socket.
      await toolbox.close();
      await mcp.close();
      // Drain and close the span store last: closing the harness settles the final spans.
      await telemetry?.close().catch(() => {});
    },
    mcp: mcp as McpRuntime,
  };

  setRuntimeRef(runtime);
  return runtime;
}

export { ConversationBusy };

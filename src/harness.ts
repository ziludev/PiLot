import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { dirname, join, resolve } from "node:path";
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
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { assertModelAvailable, createAgentModels, warnIfRoutingGroup } from "./runtime/models.ts";
import { openTelemetry } from "./runtime/telemetry.ts";
import { chooseName } from "./runtime/identity.ts";
import { HandoffDoc, takeRequest } from "./extensions/handoff.ts";
import { alertReport, reportLine } from "./core/alerts.ts";
import { retryPolicy } from "./core/availability.ts";
import { ChatMemory, GlobalMemory, type Note } from "./extensions/memory.ts";
import { ChatPolicy, memoryOwnerOf } from "./core/access.ts";
import { stepHint, type ToolStep } from "./core/details.ts";
import { answerBlocksInTx, answerTextInTx, type AnswerBlock } from "./core/answer.ts";
import { DailyDigest } from "./extensions/digest.ts";
import { UsageSampler, UsageDays, sampleUsage, usageCalendar } from "./extensions/usage-days.ts";
import { applySuggestions, curateMemory } from "./runtime/curator.ts";
import { connectMcp, type McpRuntime } from "./extensions/mcp.ts";
import { checkBudget, type BudgetCheck } from "./runtime/budget.ts";
import { notify, prewarmSurfaces, rememberSurface, setSurfaceResolver } from "./core/channel.ts";
import { note } from "./core/notes.ts";
import { setWaitRecorder } from "./core/approvals.ts";
import { setTaskEventSink } from "./core/task-events.ts";
import { grantSession, loadGrants } from "./core/grants.ts";
import { log, logError } from "./log.ts";
import { acquireStorageLock } from "./runtime/storage-lock.ts";
import { startToolbox } from "./toolbox/index.ts";
import { instrumentRegistry } from "./extensions/tracing.ts";
import type { Toolbox } from "./toolbox/client.ts";
import { ensureRepo } from "./git/changes.ts";
import { listExtensions, setExtension, type ExtensionRow } from "./extensions/extensions-admin.ts";
import { liveConversationIds } from "./core/conversations.ts";
import {
  attachBranch,
  branchNameOK,
  ensureWorktree,
  isPushed,
  localBranchExists,
  reclaimWorktrees,
  renameWorktreeBranch,
  type ReclaimResult,
} from "./git/worktree.ts";
import { adoptTarget, listStrays, type StrayRow } from "./core/stray.ts";
import { gitBranchOf } from "./git/info.ts";
import {
  addProject,
  chatBranchOf,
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
  setChatBranch,
  setWorkflow,
  workflowOf,
  type AddProjectResult,
  type ProjectWorkflow,
  type RemoveProjectResult,
  type Project,
} from "./runtime/projects.ts";
import {
  forkAt,
  lookupMessage,
  lookupThread,
  recordMessage,
  recordThread,
  threadIndex,
} from "./core/threads.ts";
import { config } from "./config.ts";
import { paths } from "./paths.ts";
import { installExtensions, writeManifest } from "./extensions.ts";
import { compactionPolicy } from "./extensions/compaction.ts";
import { context, ChatsToken, type AgentRuntime, type BranchNameResult, type ExtensionHost } from "./runtime-types.ts";
import { idNumber, toConversationId } from "./ids.ts";
import { createProjectServices } from "./harness-projects.ts";
import { createThreadServices } from "./harness-threads.ts";

export { context, ChatsToken };
export type { AgentRuntime, BranchNameResult };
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

export async function openRuntime(options: { workspace?: string } = {}): Promise<AgentRuntime> {
  const workspace = options.workspace ?? config.workspace;
  await mkdir(workspace, { recursive: true });
  // A repo in the workspace makes every edit reviewable and revertible from the client.
  if ((process.env.AGENT_WORKSPACE_GIT ?? "auto") !== "off") await ensureRepo(workspace);
  await mkdir(dirname(config.dbPath), { recursive: true });

  // Fail loudly instead of corrupting a running session.
  const releaseStorageLock = acquireStorageLock(config.dbPath);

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

  // Local late-bound host closure scoped to this runtime instance (no process-global singleton).
  let harnessRef: Harness | undefined;
  let runtimeRef: AgentRuntime | undefined;
  const host: ExtensionHost = {
    getHarness: () => harnessRef,
    getSessionContext: () => context,
    getRuntime: () => runtimeRef,
  };

  // Before the first install: every tool, including MCP's, becomes a span of the turn that called it.
  const registry = createRegistry();
  instrumentRegistry(registry);
  // The boot order lives in extensions.ts; this call also refuses a catalog with a name or tool
  // claimed twice, and leaves the list on disk for `durable extensions`.
  const installed = installExtensions(registry, { toolbox, mcp, host });
  writeManifest(paths.data, installed);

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
  harnessRef = harness;
  setTaskEventSink(harness, context);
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
      .catch((error: unknown) => logError("harness", "could not record wait metric", error));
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
    const stored = await harness.snapshot(DefaultModel, context).catch((error: unknown) => { logError("harness", "could not snapshot default model", error); return undefined; });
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

  const { ensureCheckout, checkoutDir, conversationFor, newConversation, baseBranchOf, workflowFor, originBranchOf, cwdOf, extensions, setExtensionForChat, branchOf, setBranchName, setBaseBranch, switchProject, projectPathOf, strays, adoptWorktree, reclaimOrphans } = createProjectServices({ harness, registry, builtin, agentChangeNow });
  const { surfaceOf, attachSurface, turnPage, conversationForThread, recordMessage: recordMessageFor, turnSteps, answerText, answerBlocks } = createThreadServices({ harness, agentChangeNow, ensureCheckout, cwdOf, projectPathOf, conversationFor });
  setSurfaceResolver(surfaceOf);

  log("agent", `mcp: ${mcp.serverCount} servers, ${mcp.toolCount} tools`);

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
          const conversation = await harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("harness", "could not load moved conversation", error); return undefined; });
          if (conversation === undefined) continue;
          // Back to the sandbox, in its own worktree when there is one, so the chat keeps
          // its branch instead of landing on master.
          const worktree =
            config.worktree === "off" ? undefined : await ensureWorktree(builtin.path, conversationId);
          const dir = worktree !== undefined && worktree.status === "ok" ? worktree.dir : builtin.path;
          await conversation.configure({ cwd: dir }, context).catch((error: unknown) => logError("harness", "could not configure moved conversation cwd", error));
        }
      }
      return result;
    },
    cwdOf,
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
      const policy = await harness.snapshot(ChatPolicy, conversation.id, context).catch((error: unknown) => { logError("harness", "could not snapshot chat policy for memories", error); return undefined; });
      const owner = memoryOwnerOf(policy, idNumber(conversation.id));
      return {
        global: (await harness.snapshot(GlobalMemory, context))?.notes ?? [],
        chat: (await harness.snapshot(ChatMemory, toConversationId(owner), context))?.notes ?? [],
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
      await sampleUsage(harness, context).catch((error: unknown) => logError("harness", "could not sample usage before calendar", error));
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
      try {
        clearInterval(sweepTimer);
        await harness.close(context);
        // After the harness settles, so no tool call is still waiting on the socket.
        await toolbox.close();
        await mcp.close();
        // Drain and close the span store last: closing the harness settles the final spans.
        await telemetry?.close().catch((error: unknown) => logError("harness", "could not close telemetry", error));
      } finally {
        harnessRef = undefined;
        runtimeRef = undefined;
        // Release only after storage is closed so a successor cannot open it concurrently.
        releaseStorageLock();
      }
    },
    mcp: mcp as McpRuntime,
  };

  const chats = await harness.snapshot(ChatsToken, context).catch((error: unknown) => { logError("harness", "could not snapshot chats for prewarm", error); return undefined; });
  prewarmSurfaces(
    Object.entries(chats?.chats ?? {}).map(([surfaceId, id]) => [surfaceId, idNumber(id)]),
  );
  runtimeRef = runtime;
  return runtime;
}

export { ConversationBusy };

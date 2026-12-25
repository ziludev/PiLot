import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Harness, type Conversation } from "@earendil-works/pi-durable";
import { createRegistry } from "@earendil-works/pi-durable";
import { log, logError } from "./log.ts";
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
  listProjects,
  prepareProject,
  projectOf,
  setBase,
  setChatBranch,
  setWorkflow,
  workflowOf,
  type Project,
  type ProjectWorkflow,
} from "./runtime/projects.ts";
import { listExtensions, setExtension, type ExtensionRow } from "./extensions/extensions-admin.ts";
import { liveConversationIds } from "./core/conversations.ts";
import { config } from "./config.ts";
import { context, ChatsToken, type BranchNameResult } from "./runtime-types.ts";
import { rememberSurface } from "./core/channel.ts";
import { idNumber, toConversationId } from "./ids.ts";

type HarnessInstance = Awaited<ReturnType<typeof Harness.open>>;
type RegistryInstance = ReturnType<typeof createRegistry>;
export interface ProjectServiceDeps {
  harness: HarnessInstance;
  registry: RegistryInstance;
  builtin: Project;
  agentChangeNow: () => Promise<{
    model: { provider: string; modelId: string };
    thinkingLevel: typeof config.thinkingLevel;
    cwd: string;
    maxTurns: number;
  }>;
}

/** Worktree, branch and project lifecycle for one runtime. */
export function createProjectServices({ harness, registry, builtin, agentChangeNow }: ProjectServiceDeps) {
  async function ensureCheckout(conversationId: number): Promise<string | undefined> {
    if (config.worktree === "off") return undefined;
    const projectPath = await projectPathOf(conversationId);
    const current = await cwdOf(conversationId);
    if (current !== projectPath && existsSync(join(current, ".git"))) return current;
    const made = await ensureWorktree(projectPath, conversationId, undefined, await branchOf(conversationId));
    if (made.status !== "ok") return undefined;
    const conversation = await harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("harness", "could not load conversation for worktree", error); return undefined; });
    await conversation?.configure({ cwd: made.dir }, context).catch((error: unknown) => logError("harness", "could not configure worktree cwd", error));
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
    const mapping: { chats: Record<string, number> } | undefined = await harness.snapshot(ChatsToken, context);
    const known = mapping?.chats[surfaceId];
    if (known !== undefined) {
      const existing = await harness.conversation(
        toConversationId(known),
        context,
      );
      if (existing !== undefined) {
        await ensureCheckout(idNumber(existing.id));
        rememberSurface(idNumber(existing.id), surfaceId);
        return existing;
      }
    }
    const created = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: await agentChangeNow() },
      context,
    );

    await bindProject(harness, context, idNumber(created.id), builtin.id);
    // Each conversation works in its own worktree so parallel sessions never fight
    // over the same files. The id only exists after creation, so cwd follows in a
    // second commit; without git this stays the shared workspace.
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(builtin.path, idNumber(created.id));
      if (worktree.status === "ok") await created.configure({ cwd: worktree.dir }, context);
      else if (worktree.status === "error") log("worktree", "chat has no isolation", { conversationId: created.id, message: worktree.message });
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = idNumber(created.id);
    }, context);
    rememberSurface(idNumber(created.id), surfaceId);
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
    await bindProject(harness, context, idNumber(created.id), project.id);
    // The fork point is recorded even when the caller did not choose one, so a later
    // base change can say "that branch has commits this chat never touched".
    const origin = base ?? (await gitBranchOf(project.path)) ?? "HEAD";
    await setOrigin(harness, context, idNumber(created.id), origin);
    if (branch !== undefined && branch.length > 0) {
      await setChatBranch(harness, context, idNumber(created.id), branch);
    }
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(project.path, idNumber(created.id), base, branch);
      if (worktree.status === "ok") await created.configure({ cwd: worktree.dir }, context);
      else if (worktree.status === "error") log("worktree", "chat has no isolation", { conversationId: created.id, message: worktree.message });
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = idNumber(created.id);
    }, context);
    rememberSurface(idNumber(created.id), surfaceId);
    log("agent", "new conversation", { surfaceId, conversationId: idNumber(created.id) });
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
    const conversation = await harness.conversation(toConversationId(conversationId), context).catch((error: unknown) => { logError("harness", "could not load conversation for cwdOf", error); return undefined; });
    const agent = conversation === undefined ? undefined : await conversation.agent(context).catch((error: unknown) => { logError("harness", "could not read agent for cwdOf", error); return undefined; });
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
    const conversation = await harness.conversation(toConversationId(conversationId), context);
    if (conversation === undefined) return { error: "会话不存在", candidates: names };

    await bindProject(harness, context, conversationId, project.id);
    const origin = base ?? (await gitBranchOf(project.path)) ?? "HEAD";
    await setOrigin(harness, context, conversationId, origin);

    // Move the cwd first, then the worktree: a failed checkout must not leave the chat
    // pointing at a directory that does not exist.
    let dir = project.path;
    let branch = origin;
    await conversation.configure({ cwd: project.path }, context).catch((error: unknown) => logError("harness", "could not configure project cwd", error));
    if (config.worktree !== "off") {
      const worktree = await ensureWorktree(project.path, conversationId, base);
      if (worktree.status === "ok") {
        dir = worktree.dir;
        branch = worktree.branch;
        await conversation.configure({ cwd: worktree.dir }, context).catch((error: unknown) => logError("harness", "could not configure project worktree cwd", error));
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
    await bindProject(harness, context, idNumber(created.id), project.id);
    // The origin is the branch the checkout is on: that is what the work will be
    // compared against and merged back from.
    await setOrigin(harness, context, idNumber(created.id), target.branch);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsToken);
      doc.chats[surfaceId] = idNumber(created.id);
    }, context);
    rememberSurface(idNumber(created.id), surfaceId);
    log("worktree", "adopted stray checkout", {
      surfaceId,
      conversationId: idNumber(created.id),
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
    const inspection = await harness.inspect(context).catch((error: unknown) => { logError("harness", "could not inspect harness tasks", error); return undefined; });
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
          const cwd = await cwdOf(id).catch((error: unknown) => {
            logError("harness", "could not read conversation cwd for worktree owner map", error);
            return "";
          });
          if (cwd.length > 0) owners.set(resolve(cwd), id);
        }
      }
      return owners.get(resolve(dir));
    };
    for (const project of await listProjects(harness, context)) {
      const result = await reclaimWorktrees(project.path, live, { idleDays: effectiveIdleDays, busy, ownerOf }).catch((error: unknown) => {
        logError("worktree", `could not reclaim worktrees for ${project.path}`, error);
        return empty;
      });
      removed.push(...result.removed);
      kept.push(...result.kept);
    }
    return { removed, kept };
  }

  return {
    ensureCheckout, checkoutDir, conversationFor, newConversation, baseBranchOf, workflowFor, originBranchOf,
    cwdOf, extensions, setExtensionForChat, branchOf, setBranchName, setBaseBranch, switchProject,
    projectPathOf, strays, adoptWorktree, reclaimOrphans,
  };
}

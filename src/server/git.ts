

import { ChatsToken } from "../runtime-types.ts";

import { log, logError } from "../log.ts";
import { config } from "../config.ts";

import { collectChanges, commitChanges, ensureRepo } from "../git/changes.ts";
import { mergeWorktree } from "../git/worktree.ts";




import { removeWorktree, worktreePaths } from "../git/worktree.ts";
import { branches, commitDiff, commitLog, compareUrl, gitBranchOf, pushBranch, remoteInfo } from "../git/info.ts";
import { createBranch, deleteBranch, listBranches } from "../git/branches.ts";
import { createMergeRequest, findMergeRequest, mergeMergeRequest } from "../git/mr.ts";
import { jobTrace, pipelineWithJobs, retryWork } from "../git/pipeline.ts";

import { readFile } from "node:fs/promises";





import { buildStray } from "./wire.ts";
import { conversationIdOf, entryText, execGit, readJson, reply, resolveWorkspaceFile } from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { idNumber } from "../ids.ts";


export async function handleGitRoutes(c: ServerRouteContext): Promise<boolean> {
  const { runtime, context, req, res, url, path, resolveConversation, dirFor } = c;
if (req.method === "POST" && path === "/api/worktree/remove") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const force = body["force"] === true;
  const result = await removeWorktree(await runtime.projectPathOf(conversationId), conversationId, {
    force,
    base: await runtime.baseBranchOf(conversationId),
    // An adopted stray is not where the conversation id says it is.
    dir: await runtime.checkoutDir(conversationId),
  });
  // The conversation and its transcript stay: only the checkout is gone. Point it
  // back at the shared workspace so the chat keeps working instead of failing
  // every tool call on a missing cwd.
  if (result.status === "removed" || result.status === "absent") {
    const conversation = await resolveConversation(conversationId);
    await conversation?.configure({ cwd: config.workspace }, context).catch((error: unknown) => { logError("http", "could not reset conversation cwd", error); });
  }
  return reply(res, 200, { ...result, conversationId });
}
if (req.method === "POST" && path === "/api/branch-name") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const branch = typeof body["branch"] === "string" ? (body["branch"] as string).trim() : "";
  if (branch.length === 0) return reply(res, 400, { error: "branch required" });
  const named = await runtime.setBranchName(conversationId, branch);
  log("http", "branch name", { conversationId, branch, status: named.status });
  return reply(res, 200, named);
}
if (req.method === "GET" && path === "/api/worktrees") {
  const projectId = url.searchParams.get("projectId") ?? undefined;
  const rows = await runtime.strays(projectId);
  // Built at the wire boundary: the store keeps `conversationId` optional, the
  // client's struct has an int, and the fixture should show the key either way.
  return reply(res, 200, { worktrees: rows.map(buildStray) });
}
if (req.method === "POST" && path === "/api/worktrees/adopt") {
  const body = await readJson(req);
  const dir = typeof body["dir"] === "string" ? (body["dir"] as string) : "";
  const projectId = typeof body["projectId"] === "string" ? (body["projectId"] as string) : undefined;
  const requested = typeof body["surfaceId"] === "string" ? (body["surfaceId"] as string) : "";
  const surfaceId = requested.startsWith("client:") ? requested : `client:${Date.now().toString(36)}`;
  if (dir.length === 0) return reply(res, 400, { error: "dir required" });
  const adopted = await runtime.adoptWorktree(surfaceId, projectId, dir);
  if ("error" in adopted) return reply(res, 400, { error: adopted.error });
  return reply(res, 200, {
    conversationId: idNumber(adopted.conversation.id),
    surfaceId,
    dir: adopted.dir,
    branch: adopted.branch,
  });
}
if (req.method === "GET" && path === "/api/changes") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  const dir = await dirFor(Number.isFinite(conversationId) ? conversationId : undefined);
  const snapshot = await collectChanges(dir);
  const branch = await execGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
  return reply(res, 200, { ...snapshot, workspace: dir, branch: branch.trim() });
}
if (req.method === "POST" && path === "/api/commit") {
  const body = await readJson(req);
  const message = typeof body["message"] === "string" && body["message"].trim().length > 0
    ? (body["message"] as string)
    : "workspace: checkpoint";
  const dir = await dirFor(conversationIdOf(body));
  await ensureRepo(dir);
  const head = await commitChanges(dir, message);
  return reply(res, 200, { head });
}
if (req.method === "GET" && path === "/api/file") {
  const root = await dirFor(Number(url.searchParams.get("conversationId")));
  const requested = url.searchParams.get("path") ?? "";
  const resolved = await resolveWorkspaceFile(root, requested);
  if (!resolved.ok) return reply(res, resolved.status, { error: resolved.error });
  const MAX = 512 * 1024;
  const raw = await readFile(resolved.absolute);
  const truncated = raw.byteLength > MAX;
  const content = raw.subarray(0, MAX).toString("utf8");
  return reply(res, 200, {
    path: resolved.rel,
    size: resolved.size,
    truncated,
    lines: content.split("\n").length,
    content,
  });
}
if (req.method === "GET" && path === "/api/search") {
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length < 2) return reply(res, 200, { hits: [] });
  const needle = query.toLowerCase();
  const chats = (await runtime.harness.snapshot(ChatsToken, context).catch(() => undefined)) as
    | { chats: Record<string, number> }
    | undefined;
  const ids = Object.values(chats?.chats ?? {}).slice(0, 60);
  const hits: Array<{ conversationId: number; entryId: number; kind: string; snippet: string }> = [];
  for (const id of ids) {
    if (hits.length >= 30) break;
    const conversation = await resolveConversation(id);
    if (conversation === undefined) continue;
    const page = await conversation
      .entries({ order: "descending" }, 300, undefined, context)
      .catch(() => undefined);
    if (page === undefined) continue;
    for (const entry of page.items) {
      // Search the readable text, not the raw JSON: a snippet of escaped
      // tool payloads is useless in a result list.
      const text = entryText(entry.model);
      const at = text.toLowerCase().indexOf(needle);
      if (at === -1) continue;
      hits.push({
        conversationId: id,
        entryId: idNumber(entry.id),
        kind: entry.kind,
        snippet: text.slice(Math.max(0, at - 60), at + 120).replace(/\s+/g, " ").trim(),
      });
      if (hits.length >= 30) break;
    }
  }
  return reply(res, 200, { hits });
}
if (req.method === "POST" && path === "/api/merge") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const result = await mergeWorktree(
    await runtime.projectPathOf(conversationId),
    conversationId,
    await runtime.baseBranchOf(conversationId),
    // An adopted stray is not where the conversation id says it is.
    await runtime.checkoutDir(conversationId),
  );
  log("http", "merge requested", { conversationId, status: result.status });
  return reply(res, 200, result);
}
if (req.method === "GET" && path === "/api/git") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  const worktree = await dirFor(conversationId);
  const projectPath = await runtime.projectPathOf(conversationId);
  const base = await runtime.baseBranchOf(conversationId);
  const [commits, branchList, remote] = await Promise.all([
    commitLog(worktree, projectPath, Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 100), base),
    branches(projectPath),
    remoteInfo(projectPath),
  ]);
  const head = await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
  return reply(res, 200, {
    worktree,
    branch: head.trim(),
    base,
    origin: await runtime.originBranchOf(conversationId).catch(() => undefined),
    commits,
    branches: branchList,
    remote,
    compareUrl: compareUrl(remote, base.trim(), head.trim()),
  });
}
if (req.method === "POST" && path === "/api/git/base") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  const branch = typeof body["base"] === "string" ? (body["base"] as string).trim() : "";
  if (conversationId === undefined || branch.length === 0) {
    return reply(res, 400, { error: "conversationId and base required" });
  }
  await runtime.setBaseBranch(conversationId, branch);
  return reply(res, 200, { ok: true, base: branch });
}
if (req.method === "GET" && path === "/api/branches") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  const projectPath = await runtime.projectPathOf(conversationId);
  const worktree = await dirFor(conversationId);
  const base = await runtime.baseBranchOf(conversationId);
  const current = (await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  const listing = await listBranches(projectPath, { base: base.trim(), current });
  // named is what a person typed for this chat, which differs from the derived
  // default and is what every other project's checkout of this chat will use.
  const named = (await runtime.branchOf(conversationId)) ?? "";
  // projectId is what a workflow edit is addressed to; the path is not an id.
  const projectId = await runtime.projectOfConversation(conversationId);
  return reply(res, 200, { project: projectPath, projectId, worktree, named, ...listing });
}
if (req.method === "POST" && path === "/api/branch") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
  const name = typeof body["name"] === "string" ? (body["name"] as string).trim() : "";
  if (name.length === 0) return reply(res, 400, { error: "name required" });
  const projectPath = await runtime.projectPathOf(conversationId);
  const base = (await runtime.baseBranchOf(conversationId)).trim();
  if (action === "create") {
    const from = typeof body["from"] === "string" ? (body["from"] as string).trim() : "";
    const result = await createBranch(projectPath, name, { from, base });
    log("http", "branch create", { conversationId, name, status: result.status });
    return reply(res, 200, result);
  }
  if (action === "delete") {
    const result = await deleteBranch(projectPath, name, { base });
    log("http", "branch delete", { conversationId, name, status: result.status });
    return reply(res, 200, result);
  }
  return reply(res, 400, { error: "unknown action" });
}
if (req.method === "GET" && path === "/api/mr") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  const projectPath = await runtime.projectPathOf(conversationId);
  const worktree = await dirFor(conversationId);
  const branch = (await gitBranchOf(worktree)).trim();
  const base = (await runtime.baseBranchOf(conversationId)).trim();
  const remote = await remoteInfo(projectPath);
  const where = { project: projectPath, worktree, branch, base, remote };
  if (remote.kind !== "gitlab") {
    return reply(res, 200, { ...where, status: remote.kind === "none" ? "no-remote" : "not-gitlab" });
  }
  if (branch.length === 0 || branch === "HEAD") return reply(res, 200, { ...where, status: "detached" });
  const lookup = await findMergeRequest(projectPath, branch);
  return reply(res, 200, { ...where, ...lookup });
}
if (req.method === "POST" && path === "/api/mr") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
  const projectPath = await runtime.projectPathOf(conversationId);
  const worktree = await dirFor(conversationId);
  const branch = (await gitBranchOf(worktree)).trim();
  const base = (await runtime.baseBranchOf(conversationId)).trim();
  if (action === "create") {
    const title = typeof body["title"] === "string" ? (body["title"] as string).trim() : "";
    const text = typeof body["body"] === "string" ? (body["body"] as string) : undefined;
    if (branch.length === 0 || branch === "HEAD") return reply(res, 400, { error: "detached head" });
    const target = typeof body["target"] === "string" ? (body["target"] as string).trim() : base;
    const created = await createMergeRequest(projectPath, {
      source: branch,
      target: target.length > 0 ? target : base,
      title: title.length > 0 ? title : branch,
      body: text,
      draft: body["draft"] === true,
    });
    log("http", "mr create", { conversationId, branch, status: created.status });
    return reply(res, 200, created);
  }
  if (action === "merge") {
    const iid = Number(body["iid"]);
    const merged = await mergeMergeRequest(projectPath, iid, {
      squash: body["squash"] === true,
      removeSource: body["removeSource"] === true,
    });
    log("http", "mr merge", { conversationId, iid, status: merged.status });
    return reply(res, 200, merged);
  }
  return reply(res, 400, { error: "unknown action" });
}
if (req.method === "GET" && path === "/api/pipeline") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  if (!Number.isFinite(conversationId)) return reply(res, 400, { error: "conversationId required" });
  const projectPath = await runtime.projectPathOf(conversationId);
  const worktree = await dirFor(conversationId);
  const branch = (await gitBranchOf(worktree)).trim();
  if (branch.length === 0 || branch === "HEAD") {
    return reply(res, 200, { project: projectPath, worktree, branch, status: "detached" });
  }
  const lookup = await pipelineWithJobs(projectPath, branch);
  return reply(res, 200, { worktree, ...lookup });
}
if (req.method === "GET" && path === "/api/job") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  const jobId = Number(url.searchParams.get("jobId"));
  const tail = Number(url.searchParams.get("tail") ?? "80");
  if (!Number.isFinite(conversationId) || !Number.isFinite(jobId)) {
    return reply(res, 400, { error: "conversationId and jobId required" });
  }
  const trace = await jobTrace(await runtime.projectPathOf(conversationId), jobId, Number.isFinite(tail) ? tail : 80);
  return reply(res, 200, { jobId, ...trace });
}
if (req.method === "POST" && path === "/api/pipeline") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const action = body["action"] === "cancel" ? "cancel" : "retry";
  const jobId = Number(body["jobId"]);
  const pipelineId = Number(body["pipelineId"]);
  const wrote = await retryWork(await runtime.projectPathOf(conversationId), {
    action,
    jobId: Number.isFinite(jobId) && jobId > 0 ? jobId : undefined,
    pipelineId: Number.isFinite(pipelineId) && pipelineId > 0 ? pipelineId : undefined,
  });
  log("http", "pipeline write", { conversationId, action, jobId, pipelineId, status: wrote.status });
  return reply(res, 200, wrote);
}
if (req.method === "GET" && path === "/api/git/diff") {
  const conversationId = Number(url.searchParams.get("conversationId"));
  const hash = url.searchParams.get("hash") ?? "";
  if (!Number.isFinite(conversationId) || !/^[0-9a-f]{6,40}$/i.test(hash)) {
    return reply(res, 400, { error: "conversationId and hash required" });
  }
  const diff = await commitDiff(await dirFor(conversationId), hash);
  return reply(res, 200, { hash, diff });
}
if (req.method === "POST" && path === "/api/git/push") {
  const body = await readJson(req);
  const conversationId = conversationIdOf(body);
  if (conversationId === undefined) return reply(res, 400, { error: "conversationId required" });
  const worktree = await dirFor(conversationId);
  const projectPath = await runtime.projectPathOf(conversationId);
  const branch =
    (await execGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() ||
    worktreePaths(projectPath, conversationId).branch;
  const result = await pushBranch(worktree, projectPath, branch, {
    dryRun: body["dryRun"] === true,
    base: await runtime.baseBranchOf(conversationId),
  });
  return reply(res, 200, result);
}
if (req.method === "POST" && path === "/api/worktrees/prune") {
  const body = await readJson(req);
  const days = typeof body["days"] === "number" && Number.isFinite(body["days"]) && body["days"] >= 0
    ? body["days"]
    : undefined;
  const result = await runtime.reclaimOrphans(days);
  return reply(res, 200, result);
}
  return false;
}

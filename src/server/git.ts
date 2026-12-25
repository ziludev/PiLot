import { readFile } from "node:fs/promises";
import { logError } from "../log.ts";
import { ChatsToken } from "../runtime-types.ts";
import { collectChanges } from "../git/changes.ts";
import { buildStray } from "./wire.ts";
import { entryText, execGit, readJson, reply, resolveWorkspaceFile } from "./http-util.ts";
import type { ServerRouteContext } from "./context.ts";
import { idNumber } from "../ids.ts";

export async function handleGitRoutes(c: ServerRouteContext): Promise<boolean> {
  const { runtime, context, req, res, url, path, resolveConversation, dirFor } = c;
  if (req.method === "GET" && path === "/api/worktrees") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const rows = await runtime.strays(projectId);
    // Built at the wire boundary: the store keeps `conversationId` optional, the
    // client's struct has an int, and the fixture should show the key either way.
    return reply(res, 200, { worktrees: rows.map(buildStray) });
  }
  if (req.method === "GET" && path === "/api/changes") {
    const conversationId = Number(url.searchParams.get("conversationId"));
    const dir = await dirFor(Number.isFinite(conversationId) ? conversationId : undefined);
    const snapshot = await collectChanges(dir);
    const branch = await execGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch((error: unknown) => { logError("http", "could not read branch for changes", error); return ""; });
    return reply(res, 200, { ...snapshot, workspace: dir, branch: branch.trim() });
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
    const chats = (await runtime.harness.snapshot(ChatsToken, context).catch((error: unknown) => { logError("http", "could not read chats snapshot for search", error); return undefined; })) as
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
        .catch((error: unknown) => { logError("http", "could not read conversation entries for search", error); return undefined; });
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

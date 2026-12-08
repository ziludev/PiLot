import { useState } from "react";
import {
  AlertTriangle,
  Check,
  Cpu,
  FolderGit2,
  GitBranch,
  MessageSquare,
  Plus,
  Search,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { api } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";
import type { WireSurface } from "../../types/kernel.ts";

export function LeftRail() {
  const {
    bridgeState,
    approvals,
    outbox,
    selectedConversationId,
    selectConversation,
    centerMode,
    setCenterMode,
    createNewConversation,
    resolveApproval,
    refreshGlobal,
  } = useWorkbench();

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<
    Array<{ conversationId: number; entryId: number; snippet: string }> | null
  >(null);
  const [showArchived, setShowArchived] = useState(false);

  const surfaces = bridgeState?.surfaces ?? [];
  const projects = new Map((bridgeState?.projects ?? []).map((p) => [p.id, p]));

  const visibleSurfaces = surfaces.filter((s) => showArchived || !s.archived);
  const topLevel = visibleSurfaces.filter((s) => s.threadParent === null);
  const childrenByParent = new Map<number, WireSurface[]>();
  for (const s of visibleSurfaces) {
    if (s.threadParent !== null) {
      const list = childrenByParent.get(s.threadParent) ?? [];
      list.push(s);
      childrenByParent.set(s.threadParent, list);
    }
  }

  const runSearch = async (value: string) => {
    setQuery(value);
    if (value.trim().length < 2) {
      setSearchResults(null);
      return;
    }
    try {
      const res = await api.search(value.trim());
      setSearchResults(res.hits.slice(0, 12));
    } catch {
      setSearchResults([]);
    }
  };

  const attentionCount = approvals.length + outbox.dead.length;

  return (
    <aside className="flex h-full w-76 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950/90">
      {/* Brand + Mode Switcher */}
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-amber-500/15 text-xs font-bold text-amber-400 ring-1 ring-amber-500/30">
            π
          </span>
          <div>
            <div className="text-xs font-semibold tracking-wide text-zinc-100">PiLot Workbench</div>
            <div className="text-[10px] text-zinc-500">Durable Agent Runtime</div>
          </div>
        </div>
        <button
          onClick={() => void createNewConversation()}
          title="新建本地会话"
          className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 ring-1 ring-zinc-700/80 hover:bg-zinc-800"
        >
          <Plus className="h-3.5 w-3.5" />
          新建
        </button>
      </div>

      {/* Primary Workbench Modes */}
      <div className="grid grid-cols-3 gap-1 border-b border-zinc-800/80 p-1.5">
        <button
          onClick={() => setCenterMode("stream")}
          className={`flex items-center justify-center gap-1 rounded px-2 py-1.5 text-[11px] font-medium transition ${
            centerMode === "stream"
              ? "bg-zinc-800 text-zinc-100 shadow-sm"
              : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          执行流
        </button>
        <button
          onClick={() => setCenterMode("tasks")}
          className={`flex items-center justify-center gap-1 rounded px-2 py-1.5 text-[11px] font-medium transition ${
            centerMode === "tasks"
              ? "bg-zinc-800 text-zinc-100 shadow-sm"
              : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          }`}
        >
          <Cpu className="h-3.5 w-3.5" />
          任务图
          {(bridgeState?.tasks.length ?? 0) > 0 && (
            <span className="rounded bg-amber-500/20 px-1 text-[10px] text-amber-300">
              {bridgeState?.tasks.length}
            </span>
          )}
        </button>
        <button
          onClick={() => setCenterMode("ops")}
          className={`flex items-center justify-center gap-1 rounded px-2 py-1.5 text-[11px] font-medium transition ${
            centerMode === "ops"
              ? "bg-zinc-800 text-zinc-100 shadow-sm"
              : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          }`}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          治理
        </button>
      </div>

      {/* Needs Attention Triage */}
      {attentionCount > 0 && (
        <div className="border-b border-amber-500/20 bg-amber-950/15 px-3 py-2">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-amber-300">
            <span className="flex items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5" />
              需要处理 ({attentionCount})
            </span>
          </div>
          <div className="space-y-1.5">
            {approvals.map((app) => (
              <div
                key={app.callId}
                className="rounded-md border border-amber-500/30 bg-zinc-900/90 p-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-1 font-medium text-amber-200">
                  <span className="truncate font-mono">{app.tool}</span>
                  {app.conversationId !== undefined && (
                    <button
                      onClick={() => selectConversation(app.conversationId!)}
                      className="shrink-0 text-[10px] text-zinc-400 underline hover:text-zinc-200"
                    >
                      #{app.conversationId}
                    </button>
                  )}
                </div>
                <p className="mt-0.5 line-clamp-2 text-[10px] text-zinc-400">{app.summary}</p>
                <div className="mt-1.5 flex items-center gap-1">
                  <button
                    onClick={() => void resolveApproval(app.callId, true)}
                    className="inline-flex items-center gap-0.5 rounded bg-emerald-600/80 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-500"
                  >
                    <Check className="h-3 w-3" /> 允许
                  </button>
                  <button
                    onClick={() => void resolveApproval(app.callId, false)}
                    className="inline-flex items-center gap-0.5 rounded bg-rose-600/80 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-rose-500"
                  >
                    <X className="h-3 w-3" /> 拒绝
                  </button>
                </div>
              </div>
            ))}

            {outbox.dead.length > 0 && (
              <div className="flex items-center justify-between rounded-md border border-rose-500/30 bg-rose-950/20 px-2 py-1.5 text-[11px] text-rose-200">
                <span className="flex items-center gap-1">
                  <Send className="h-3 w-3" />
                  Outbox 死信 {outbox.dead.length} 条
                </span>
                <button
                  onClick={() => void api.retryOutbox().then(() => refreshGlobal())}
                  className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] hover:bg-rose-500/30"
                >
                  全部重投
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Search */}
      <div className="border-b border-zinc-800/80 px-2.5 py-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-zinc-500" />
          <input
            value={query}
            onChange={(e) => void runSearch(e.target.value)}
            placeholder="搜索历史消息..."
            className="w-full rounded-md border border-zinc-800 bg-zinc-900/70 py-1 pl-7 pr-6 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-amber-500/50 focus:outline-none"
          />
          {query && (
            <button
              onClick={() => {
                setQuery("");
                setSearchResults(null);
              }}
              className="absolute right-1.5 text-zinc-500 hover:text-zinc-300"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Surface List / Search Results */}
      <div className="flex-1 overflow-y-auto px-2 py-2">
        {searchResults !== null ? (
          <div className="space-y-1">
            <div className="px-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              搜索结果 ({searchResults.length})
            </div>
            {searchResults.map((item) => (
              <button
                key={`${item.conversationId}-${item.entryId}`}
                onClick={() => selectConversation(item.conversationId)}
                className="w-full rounded-md border border-zinc-800/70 bg-zinc-900/50 p-2 text-left hover:border-zinc-700 hover:bg-zinc-900"
              >
                <div className="text-[10px] font-mono text-amber-400">
                  会话 #{item.conversationId} · entry #{item.entryId}
                </div>
                <div className="mt-0.5 line-clamp-2 text-[11px] text-zinc-300">{item.snippet}</div>
              </button>
            ))}
          </div>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center justify-between px-1 pb-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Surfaces ({visibleSurfaces.length})
              </span>
              <button
                onClick={() => setShowArchived((v) => !v)}
                className="text-[10px] text-zinc-500 hover:text-zinc-300"
              >
                {showArchived ? "隐藏归档" : "显示归档"}
              </button>
            </div>

            {topLevel.map((surface) => {
              const active = surface.conversationId === selectedConversationId;
              const project = surface.projectId ? projects.get(surface.projectId) : undefined;
              const threads = childrenByParent.get(surface.conversationId) ?? [];

              return (
                <div key={surface.conversationId} className="space-y-0.5">
                  <button
                    onClick={() => selectConversation(surface.conversationId)}
                    className={`group flex w-full flex-col rounded-md px-2.5 py-2 text-left transition ${
                      active
                        ? "bg-zinc-800/90 text-zinc-100 ring-1 ring-zinc-700"
                        : "text-zinc-300 hover:bg-zinc-900/80"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-medium">
                        {surface.title || surface.surfaceId}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        {surface.lastStop && (
                          <span title={`上次结束: ${surface.lastStop}`} className="inline-flex">
                            <AlertTriangle className="h-3 w-3 text-rose-400" />
                          </span>
                        )}
                        <span className="rounded bg-zinc-900 px-1 py-0.5 text-[9px] font-mono text-zinc-400">
                          {surface.kind === "feishu"
                            ? surface.chatType === "p2p"
                              ? "飞书私聊"
                              : "飞书群"
                            : "本地"}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-zinc-500">
                      <span className="flex items-center gap-1 truncate">
                        {project && (
                          <>
                            <FolderGit2 className="h-3 w-3 shrink-0 text-zinc-500" />
                            <span className="truncate">{project.name}</span>
                          </>
                        )}
                      </span>
                      <span className="shrink-0 font-mono">
                        #{surface.conversationId} · ${surface.cost.toFixed(3)}
                      </span>
                    </div>
                  </button>

                  {threads.map((thread) => {
                    const threadActive = thread.conversationId === selectedConversationId;
                    return (
                      <button
                        key={thread.conversationId}
                        onClick={() => selectConversation(thread.conversationId)}
                        className={`ml-3 flex w-[calc(100%-0.75rem)] items-center justify-between gap-1.5 rounded-md border-l border-zinc-800 py-1.5 pl-2.5 pr-2 text-left text-[11px] transition ${
                          threadActive
                            ? "bg-zinc-800/80 text-amber-200"
                            : "text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200"
                        }`}
                      >
                        <span className="flex items-center gap-1 truncate">
                          <GitBranch className="h-3 w-3 shrink-0 text-zinc-500" />
                          <span className="truncate">{thread.title || `话题 #${thread.conversationId}`}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                          #{thread.conversationId}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}

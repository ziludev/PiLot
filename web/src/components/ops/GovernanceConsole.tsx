import { useEffect, useState } from "react";
import {
  Calendar,
  FileText,
  FolderGit2,
  KeyRound,
  Plus,
  Puzzle,
  RefreshCw,
  Send,
  Shield,
  Trash2,
} from "lucide-react";
import {
  api,
  getAuthToken,
  getBridgeUrl,
  setAuthToken,
  setBridgeUrl,
  type AccessChatRow,
  type AuditEvent,
  type ExtensionRow,
  type UsageDay,
} from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";

type OpsTab = "access" | "projects" | "outbox" | "extensions" | "usage" | "audit" | "connection";

export function GovernanceConsole() {
  const { selectedConversationId, outbox, refreshGlobal, selectConversation } = useWorkbench();
  const [tab, setTab] = useState<OpsTab>("access");
  const [chats, setChats] = useState<AccessChatRow[]>([]);
  const [extensions, setExtensions] = useState<ExtensionRow[]>([]);
  const [days, setDays] = useState<UsageDay[]>([]);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [projects, setProjects] = useState<Array<{ id: string; name: string; path: string; builtin?: boolean }>>([]);
  const [worktrees, setWorktrees] = useState<
    Array<{ dir: string; conversationId: number | null; branch: string; ahead: number }>
  >([]);
  const [newProjectPath, setNewProjectPath] = useState("");
  const [bridgeInput, setBridgeInput] = useState(getBridgeUrl());
  const [tokenInput, setTokenInput] = useState(getAuthToken());
  const [connSaved, setConnSaved] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      if (tab === "access") {
        const res = await api.getAccess();
        setChats(res.chats);
      } else if (tab === "projects") {
        const [p, w] = await Promise.all([api.getProjects(), api.getWorktrees()]);
        setProjects(p.projects);
        setWorktrees(w.worktrees);
      } else if (tab === "outbox") {
        await refreshGlobal();
      } else if (tab === "extensions" && selectedConversationId !== null) {
        const res = await api.getExtensions(selectedConversationId);
        setExtensions(res.extensions);
      } else if (tab === "usage") {
        const res = await api.getUsageCalendar(60);
        setDays(res.days);
      } else if (tab === "audit") {
        const res = await api.getAudit(60);
        setEvents(res.events);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [tab, selectedConversationId]);

  return (
    <div className="flex-1 overflow-y-auto p-5">
      <div className="mx-auto max-w-4xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1 rounded-lg border border-zinc-800 bg-zinc-900/70 p-1 text-xs">
            <button
              onClick={() => setTab("access")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "access" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Shield className="h-3.5 w-3.5" /> 通道权限
            </button>
            <button
              onClick={() => setTab("projects")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "projects" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <FolderGit2 className="h-3.5 w-3.5" /> 项目 & Worktree
            </button>
            <button
              onClick={() => setTab("outbox")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "outbox" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Send className="h-3.5 w-3.5" /> Outbox ({outbox.dead.length})
            </button>
            <button
              onClick={() => setTab("extensions")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "extensions" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Puzzle className="h-3.5 w-3.5" /> 扩展
            </button>
            <button
              onClick={() => setTab("usage")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "usage" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Calendar className="h-3.5 w-3.5" /> 费用
            </button>
            <button
              onClick={() => setTab("audit")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "audit" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <FileText className="h-3.5 w-3.5" /> 审计
            </button>
            <button
              onClick={() => setTab("connection")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 ${
                tab === "connection" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" /> 连接 & 密钥
            </button>
          </div>

          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> 刷新
          </button>
        </div>

        {tab === "access" && (
          <div className="space-y-2">
            {chats.map((c) => (
              <div
                key={c.chatId}
                className="flex items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-zinc-200">
                    {c.title || c.chatName || c.chatId}
                  </div>
                  <div className="font-mono text-[10px] text-zinc-500">
                    {c.chatId}
                    {c.conversationId !== undefined ? ` · 会话 #${c.conversationId}` : ""}
                  </div>
                </div>
                <select
                  value={c.level}
                  onChange={(e) => {
                    const level = e.target.value as "closed" | "owner" | "group";
                    void api.setAccess(c.chatId, level).then(() => load());
                  }}
                  className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 focus:outline-none"
                >
                  <option value="closed">closed</option>
                  <option value="owner">owner</option>
                  <option value="group">group</option>
                </select>
              </div>
            ))}
          </div>
        )}

        {tab === "projects" && (
          <div className="space-y-5">
            <section className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                已注册项目 ({projects.length})
              </div>
              <div className="flex gap-2">
                <input
                  value={newProjectPath}
                  onChange={(e) => setNewProjectPath(e.target.value)}
                  placeholder="输入本地仓库绝对路径..."
                  className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none"
                />
                <button
                  onClick={() => {
                    if (!newProjectPath.trim()) return;
                    void api.addProject(newProjectPath.trim()).then(() => {
                      setNewProjectPath("");
                      void load();
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-amber-400"
                >
                  <Plus className="h-3.5 w-3.5" /> 添加项目
                </button>
              </div>
              <div className="space-y-1.5">
                {projects.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-200">{p.name}</div>
                      <div className="truncate font-mono text-[10px] text-zinc-500">{p.path}</div>
                    </div>
                    {!p.builtin && (
                      <button
                        onClick={() => void api.removeProject(p.id).then(() => load())}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                        title="移除项目"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  孤儿 / 游离 Worktrees ({worktrees.length})
                </span>
                <button
                  onClick={() => void api.pruneWorktrees().then(() => load())}
                  className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
                >
                  清理已合并 Worktree
                </button>
              </div>
              {worktrees.length === 0 ? (
                <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-500">
                  没有游离的 Worktree
                </div>
              ) : (
                <div className="space-y-1.5">
                  {worktrees.map((w) => (
                    <div
                      key={w.dir}
                      className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-amber-300">{w.branch}</div>
                        <div className="truncate font-mono text-[10px] text-zinc-500">{w.dir}</div>
                      </div>
                      <button
                        onClick={() =>
                          void api.adoptWorktree(w.dir).then((res) => {
                            void refreshGlobal();
                            selectConversation(res.conversationId);
                          })
                        }
                        className="shrink-0 rounded bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                      >
                        认领为新会话
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === "outbox" && (
          <div className="space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">
                待投递: {outbox.pending.length} · 死信: {outbox.dead.length}
              </span>
              {outbox.dead.length > 0 && (
                <div className="flex gap-2">
                  <button
                    onClick={() => void api.retryOutbox().then(() => refreshGlobal())}
                    className="rounded bg-amber-500/20 px-2.5 py-1 text-[11px] text-amber-300 hover:bg-amber-500/30"
                  >
                    全部重投
                  </button>
                  <button
                    onClick={() => void api.dropOutbox().then(() => refreshGlobal())}
                    className="rounded bg-rose-500/20 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-500/30"
                  >
                    全部丢弃
                  </button>
                </div>
              )}
            </div>
            {outbox.dead.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-950/15 px-4 py-2.5"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[11px] text-rose-200">
                    {d.surfaceId ?? d.id} · 重试 {d.attempts} 次
                  </div>
                  <div className="mt-0.5 truncate text-zinc-300">{d.lastError ?? d.text}</div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    onClick={() => void api.retryOutbox(d.id).then(() => refreshGlobal())}
                    className="rounded bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                  >
                    重投
                  </button>
                  <button
                    onClick={() => void api.dropOutbox(d.id).then(() => refreshGlobal())}
                    className="rounded bg-rose-600/40 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-600/60"
                  >
                    丢弃
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === "extensions" && (
          <div className="space-y-2">
            {selectedConversationId === null ? (
              <div className="text-xs text-zinc-500">请先在左侧选择一个会话</div>
            ) : (
              extensions.map((ext) => (
                <div
                  key={ext.name}
                  className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-2.5 text-xs"
                >
                  <div>
                    <div className="font-mono font-medium text-zinc-200">{ext.name}</div>
                    {ext.description && (
                      <div className="mt-0.5 text-[11px] text-zinc-500">{ext.description}</div>
                    )}
                  </div>
                  <button
                    onClick={() =>
                      void api
                        .setExtension(selectedConversationId, ext.name, !ext.enabled)
                        .then(() => load())
                    }
                    className={`rounded-full px-3 py-1 font-mono text-[11px] font-medium ${
                      ext.enabled
                        ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {ext.enabled ? "已启用" : "已停用"}
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "usage" && (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {days.map((d) => (
              <div
                key={d.date}
                className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 font-mono text-xs"
              >
                <div className="text-[10px] text-zinc-500">{d.date}</div>
                <div className="mt-1 text-sm font-semibold text-amber-300">${d.cost.toFixed(4)}</div>
                <div className="text-[10px] text-zinc-400">{d.tokens.toLocaleString()} tok</div>
              </div>
            ))}
          </div>
        )}

        {tab === "audit" && (
          <div className="space-y-1.5">
            {events.map((ev, idx) => (
              <div
                key={idx}
                className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 font-mono text-[11px] text-zinc-300"
              >
                <span className="text-zinc-500">
                  {ev.at ? new Date(ev.at).toLocaleString() : ""}
                </span>{" "}
                <span className="text-amber-300">{ev.kind ?? "event"}</span>{" "}
                <span>{ev.detail ?? JSON.stringify(ev)}</span>
              </div>
            ))}
          </div>
        )}

        {tab === "connection" && (
          <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 text-xs">
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                内核桥接地址（留空使用默认 http://127.0.0.1:8787）
              </label>
              <input
                value={bridgeInput}
                onChange={(e) => setBridgeInput(e.target.value)}
                placeholder="http://127.0.0.1:8787"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-200 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Bearer Token（对应 .env 中的 AGENT_HTTP_TOKEN）
              </label>
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="未设置可留空"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-200 focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={() => {
                  setBridgeUrl(bridgeInput);
                  setAuthToken(tokenInput);
                  setConnSaved(true);
                  void refreshGlobal();
                }}
                className="rounded-lg bg-amber-500 px-3 py-1.5 font-medium text-zinc-950 hover:bg-amber-400"
              >
                保存并重连
              </button>
              {connSaved && <span className="text-emerald-400">已保存并触发重连</span>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

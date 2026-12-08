import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Circle,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Play,
  RefreshCw,
  Upload,
  XCircle,
} from "lucide-react";
import { api } from "../../lib/api.ts";
import type { StageReport } from "../../types/kernel.ts";

export function DeliveryPanel({
  conversationId,
  refreshKey,
}: {
  conversationId: number;
  refreshKey: number;
}) {
  const [stages, setStages] = useState<StageReport | null>(null);
  const [changes, setChanges] = useState<{
    branch?: string;
    workspace?: string;
    files?: Array<{ path: string; status: string }>;
  } | null>(null);
  const [commits, setCommits] = useState<Array<{ hash: string; subject: string }>>([]);
  const [diffView, setDiffView] = useState<{ hash: string; diff: string } | null>(null);
  const [mr, setMr] = useState<{ iid?: number; title?: string; state?: string; web_url?: string } | null>(null);
  const [pipeline, setPipeline] = useState<{
    id: number;
    status: string;
    web_url?: string;
    jobs: Array<{ id: number; name: string; stage?: string; status: string }>;
  } | null>(null);
  const [jobTrace, setJobTrace] = useState<{ jobId: number; text: string } | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    const [s, c, m, g, p] = await Promise.all([
      api.getStages(conversationId).catch(() => null),
      api.getChanges(conversationId).catch(() => null),
      api.getMr(conversationId).catch(() => ({ mr: null })),
      api.getGit(conversationId).catch(() => ({ commits: [] })),
      api.getPipeline(conversationId).catch(() => ({ pipeline: undefined, jobs: [] })),
    ]);
    setStages(s);
    setChanges(c);
    setMr(m.mr ?? null);
    setCommits((g.commits ?? []).slice(0, 6));
    setPipeline(
      p.pipeline ? { ...p.pipeline, jobs: p.jobs ?? [] } : null,
    );
  };

  useEffect(() => {
    setDiffView(null);
    setJobTrace(null);
    void load();
  }, [conversationId, refreshKey]);

  const runAction = async (fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const msg = await fn();
      setNotice(msg);
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const viewDiff = async (hash: string) => {
    if (diffView?.hash === hash) {
      setDiffView(null);
      return;
    }
    const res = await api.getGitDiff(conversationId, hash).catch(() => ({ hash, diff: "(无法读取 diff)" }));
    setDiffView(res);
  };

  const viewJob = async (jobId: number) => {
    const res = await api
      .getJobTrace(conversationId, jobId)
      .catch(() => ({ jobId, trace: "无法读取 Job 日志", lines: undefined as string[] | undefined }));
    setJobTrace({ jobId, text: res.trace ?? res.lines?.join("\n") ?? "(空日志)" });
  };

  return (
    <div className="space-y-4">
      {notice && (
        <div className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-200">
          {notice}
        </div>
      )}

      {/* Stages 4-step pipeline */}
      <section>
        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <span>交付阶段</span>
          {stages && (
            <span
              className={`font-mono text-[10px] ${
                stages.rounds >= stages.roundLimit ? "text-rose-400" : "text-zinc-400"
              }`}
            >
              评审 {stages.rounds}/{stages.roundLimit}
            </span>
          )}
        </div>
        {stages ? (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-zinc-300">
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="truncate">{stages.branch}</span>
              <span className="text-zinc-600">→</span>
              <span className="truncate text-zinc-400">{stages.target}</span>
            </div>
            <div className="space-y-1 pt-1">
              {stages.stages.map((st) => (
                <div
                  key={st.key}
                  className="rounded-md border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-2"
                >
                  <div className="flex items-center gap-2 font-medium text-zinc-200">
                    {st.state === "done" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    ) : st.state === "blocked" ? (
                      <XCircle className="h-3.5 w-3.5 text-rose-400" />
                    ) : (
                      <Circle
                        className={`h-3.5 w-3.5 ${
                          st.state === "active" ? "text-amber-400" : "text-zinc-600"
                        }`}
                      />
                    )}
                    <span>{st.label}</span>
                  </div>
                  {st.detail && <div className="mt-1 pl-5 text-[11px] text-zinc-400">{st.detail}</div>}
                  {st.blockedBy && (
                    <div className="mt-1 pl-5 text-[11px] text-rose-300">阻塞: {st.blockedBy}</div>
                  )}
                  {st.nextAction && (
                    <div className="mt-1 pl-5 text-[11px] text-amber-300/90">建议: {st.nextAction}</div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-zinc-800/70 bg-zinc-900/30 p-2.5 text-[11px] text-zinc-500">
            当前会话暂无绑定的 Git 交付阶段
          </div>
        )}
      </section>

      {/* Merge Request & Push */}
      <section className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <span className="flex items-center gap-1.5">
            <GitPullRequest className="h-3.5 w-3.5" />
            MR & 远端同步
          </span>
        </div>
        {mr ? (
          <div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-amber-300">!{mr.iid}</span>
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                {mr.state}
              </span>
            </div>
            <div className="mt-1 text-zinc-200">{mr.title}</div>
            {mr.web_url && (
              <a
                href={mr.web_url}
                target="_blank"
                rel="noreferrer"
                className="mt-1.5 inline-flex items-center gap-1 text-[10px] text-sky-400 hover:underline"
              >
                打开 MR <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            <button
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  const res = await api.pushBranch(conversationId);
                  return res.message ?? `推送状态: ${res.status ?? "ok"}`;
                })
              }
              className="inline-flex items-center justify-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            >
              <Upload className="h-3 w-3" /> Push 分支
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await api.createMr(conversationId);
                  return "MR 已创建";
                })
              }
              className="rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
            >
              创建 MR
            </button>
          </div>
        )}
      </section>

      {/* Pipeline & Jobs */}
      {pipeline && (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            <span className="flex items-center gap-1.5">
              <Play className="h-3.5 w-3.5" />
              Pipeline #{pipeline.id} ({pipeline.status})
            </span>
            <button
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await api.retryPipeline(conversationId, "retry", pipeline.id);
                  return `Pipeline #${pipeline.id} 已触发重试`;
                })
              }
              className="inline-flex items-center gap-1 text-[10px] text-amber-300 hover:underline"
            >
              <RefreshCw className="h-2.5 w-2.5" /> 重试
            </button>
          </div>
          <div className="space-y-1">
            {pipeline.jobs.map((j) => (
              <button
                key={j.id}
                onClick={() => void viewJob(j.id)}
                className="flex w-full items-center justify-between rounded bg-zinc-900/60 px-2 py-1 text-left font-mono text-[10px] hover:bg-zinc-800"
              >
                <span className="truncate text-zinc-300">{j.name}</span>
                <span className="shrink-0 text-zinc-400">{j.status}</span>
              </button>
            ))}
          </div>
          {jobTrace && (
            <div className="rounded border border-zinc-800 bg-zinc-950 p-2">
              <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-zinc-400">
                <span>Job #{jobTrace.jobId} 日志</span>
                <button onClick={() => setJobTrace(null)} className="hover:text-zinc-200">
                  关闭
                </button>
              </div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-zinc-300">
                {jobTrace.text}
              </pre>
            </div>
          )}
        </section>
      )}

      {/* Uncommitted Changes & Actions */}
      <section>
        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <span className="flex items-center gap-1.5">
            <FileDiff className="h-3.5 w-3.5" />
            Worktree 变更 ({changes?.files?.length ?? 0})
          </span>
        </div>
        {changes?.files && changes.files.length > 0 ? (
          <div className="space-y-2">
            <div className="max-h-36 space-y-1 overflow-y-auto">
              {changes.files.map((f) => (
                <div
                  key={f.path}
                  className="flex items-center justify-between gap-2 rounded bg-zinc-900/70 px-2 py-1 font-mono text-[11px]"
                >
                  <span className="truncate text-zinc-300">{f.path}</span>
                  <span className="shrink-0 text-[10px] text-amber-400">{f.status}</span>
                </div>
              ))}
            </div>
            <div className="flex gap-1.5">
              <input
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder="Commit message..."
                className="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:outline-none"
              />
              <button
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    const res = await api.commitChanges(
                      conversationId,
                      commitMsg.trim() || "workspace: checkpoint",
                    );
                    setCommitMsg("");
                    return res.head ? `已提交 ${res.head.slice(0, 7)}` : "已提交";
                  })
                }
                className="shrink-0 rounded bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-300 ring-1 ring-amber-500/30 hover:bg-amber-500/30 disabled:opacity-40"
              >
                Commit
              </button>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-zinc-500">工作区干净</div>
        )}

        <button
          disabled={busy}
          onClick={() =>
            void runAction(async () => {
              const res = await api.mergeWorktree(conversationId);
              return res.message ?? `合并状态: ${res.status}`;
            })
          }
          className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
        >
          <GitMerge className="h-3.5 w-3.5" /> 合并 Worktree 到 Base
        </button>
      </section>

      {/* Recent Commits & Diff Viewer */}
      {commits.length > 0 && (
        <section className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            <GitCommitHorizontal className="h-3.5 w-3.5" />
            <span>最近提交</span>
          </div>
          <div className="space-y-1">
            {commits.map((c) => (
              <button
                key={c.hash}
                onClick={() => void viewDiff(c.hash)}
                className="flex w-full items-center gap-2 rounded bg-zinc-900/50 px-2 py-1 text-left text-[11px] hover:bg-zinc-800"
              >
                <span className="shrink-0 font-mono text-[10px] text-amber-400">
                  {c.hash.slice(0, 7)}
                </span>
                <span className="truncate text-zinc-300">{c.subject}</span>
              </button>
            ))}
          </div>
          {diffView && (
            <pre className="max-h-48 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[10px] text-zinc-300">
              {diffView.diff}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}

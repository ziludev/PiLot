import { useEffect, useState } from "react";
import { ArrowUpRight, Cpu, FileLock2, GitFork } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";
import type { WireTask } from "../../types/kernel.ts";

export function SubagentPanel({
  conversationId,
  refreshKey,
}: {
  conversationId: number;
  refreshKey: number;
}) {
  const { conversationView, bridgeState, selectConversation } = useWorkbench();
  const [tasks, setTasks] = useState<WireTask[]>([]);

  useEffect(() => {
    void api
      .getTasks()
      .then((res) => setTasks(res.tasks))
      .catch(() => setTasks([]));
  }, [conversationId, refreshKey]);

  const contractPaths = (
    conversationView?.docs["app.contract"] as { paths?: string[] } | undefined
  )?.paths;

  const relatedTasks = tasks.filter(
    (t) => t.conversationId === conversationId || t.owner === conversationId,
  );
  const childSurfaces = (bridgeState?.surfaces ?? []).filter(
    (s) => s.threadParent === conversationId,
  );

  return (
    <div className="space-y-4">
      {/* Frozen Contract Files */}
      <section>
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
          <FileLock2 className="h-3.5 w-3.5" />
          <span>契约文件锁定 ({contractPaths?.length ?? 0})</span>
        </div>
        {contractPaths && contractPaths.length > 0 ? (
          <div className="space-y-1">
            {contractPaths.map((p) => (
              <div
                key={p}
                className="rounded border border-amber-500/30 bg-amber-950/20 px-2 py-1 font-mono text-[11px] text-amber-200"
              >
                {p}
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded border border-zinc-800/60 bg-zinc-900/20 px-2.5 py-2 text-[11px] text-zinc-500">
            当前会话未冻结契约文件
          </div>
        )}
      </section>

      {/* Child Conversations / Topic Forks */}
      <section>
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <GitFork className="h-3.5 w-3.5" />
          <span>派生子会话 ({childSurfaces.length})</span>
        </div>
        {childSurfaces.length === 0 ? (
          <div className="rounded border border-zinc-800/60 bg-zinc-900/20 px-2.5 py-2 text-[11px] text-zinc-500">
            暂无派生子会话
          </div>
        ) : (
          <div className="space-y-1.5">
            {childSurfaces.map((s) => (
              <button
                key={s.conversationId}
                onClick={() => selectConversation(s.conversationId)}
                className="flex w-full items-center justify-between rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-2 text-left text-[11px] hover:border-zinc-700 hover:bg-zinc-900"
              >
                <span className="truncate text-zinc-200">
                  {s.title || `会话 #${s.conversationId}`}
                </span>
                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-amber-300">
                  #{s.conversationId} <ArrowUpRight className="h-3 w-3" />
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Active Tasks for this Conversation */}
      <section>
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <Cpu className="h-3.5 w-3.5" />
          <span>关联任务 ({relatedTasks.length})</span>
        </div>
        {relatedTasks.length === 0 ? (
          <div className="rounded border border-zinc-800/60 bg-zinc-900/20 px-2.5 py-2 text-[11px] text-zinc-500">
            当前会话无活跃后台任务
          </div>
        ) : (
          <div className="space-y-1.5">
            {relatedTasks.map((t) => (
              <div
                key={t.id}
                className="rounded-md border border-zinc-800 bg-zinc-900/50 p-2 text-[11px]"
              >
                <div className="flex items-center justify-between font-mono">
                  <span className="text-zinc-200">
                    #{t.id} · {t.kind}
                  </span>
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                    {t.state}
                  </span>
                </div>
                {t.title && <div className="mt-1 truncate text-zinc-400">{t.title}</div>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

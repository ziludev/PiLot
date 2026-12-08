import { useEffect, useState } from "react";
import { CalendarClock, Clock, Cpu, FileText, RefreshCw, XCircle } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";
import type { WireTask } from "../../types/kernel.ts";

export function TaskGraphConsole() {
  const { selectConversation } = useWorkbench();
  const [tasks, setTasks] = useState<WireTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedLog, setSelectedLog] = useState<{ id: number; text: string } | null>(null);
  const [rescheduleId, setRescheduleId] = useState<number | null>(null);
  const [scheduleInput, setScheduleInput] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getTasks();
      setTasks(res.tasks);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(timer);
  }, []);

  const viewLog = async (id: number) => {
    const res = await api
      .getTaskLog(id)
      .catch(() => ({ log: "无法读取日志", lines: undefined as string[] | undefined }));
    const text = res.log ?? res.lines?.join("\n") ?? "(无日志)";
    setSelectedLog({ id, text });
  };

  const submitReschedule = async () => {
    if (rescheduleId === null || !scheduleInput.trim()) return;
    setNotice(null);
    try {
      await api.rescheduleTask(rescheduleId, scheduleInput.trim());
      setRescheduleId(null);
      setScheduleInput("");
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-5">
      <div className="mx-auto max-w-4xl space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">全局任务图 (TaskGraph)</h2>
            <p className="text-xs text-zinc-500">
              展示内核中所有持久化任务（运行中 / 等待 / 定时休眠 / 后台 Routine）
            </p>
          </div>
          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> 刷新
          </button>
        </div>

        {notice && (
          <div className="rounded-md border border-rose-500/30 bg-rose-950/20 px-3 py-2 text-xs text-rose-200">
            {notice}
          </div>
        )}

        {tasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 py-12 text-center text-xs text-zinc-500">
            当前没有活跃或休眠中的持久化任务
          </div>
        ) : (
          <div className="space-y-2">
            {tasks.map((t) => (
              <div
                key={t.id}
                className="rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-xs"
              >
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <Cpu className="h-3.5 w-3.5 text-amber-400" />
                      <span className="font-mono font-semibold text-zinc-100">
                        #{t.id} · {t.kind}
                      </span>
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                        {t.state}
                      </span>
                      {t.background && (
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                          background
                        </span>
                      )}
                    </div>
                    {t.title && <div className="truncate text-zinc-300">{t.title}</div>}
                    <div className="flex items-center gap-3 font-mono text-[10px] text-zinc-500">
                      <button
                        onClick={() => selectConversation(t.conversationId)}
                        className="underline hover:text-zinc-300"
                      >
                        会话 #{t.conversationId}
                      </button>
                      {t.owner !== null && <span>owner #{t.owner}</span>}
                      {t.until !== null && (
                        <span className="inline-flex items-center gap-1 text-violet-300">
                          <Clock className="h-3 w-3" /> 唤醒: {new Date(t.until).toLocaleString()}
                        </span>
                      )}
                      {t.spend && <span>${t.spend.cost.toFixed(4)}</span>}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      onClick={() => void viewLog(t.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
                    >
                      <FileText className="h-3.5 w-3.5" /> 日志
                    </button>
                    {t.kind === "app.routine" && (
                      <button
                        onClick={() => setRescheduleId(rescheduleId === t.id ? null : t.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
                      >
                        <CalendarClock className="h-3.5 w-3.5" /> 改期
                      </button>
                    )}
                    <button
                      onClick={() => void api.cancelTask(t.id).then(() => load())}
                      className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20"
                    >
                      <XCircle className="h-3.5 w-3.5" /> 取消
                    </button>
                  </div>
                </div>

                {rescheduleId === t.id && (
                  <div className="mt-2.5 flex items-center gap-2 border-t border-zinc-800 pt-2.5">
                    <input
                      value={scheduleInput}
                      onChange={(e) => setScheduleInput(e.target.value)}
                      placeholder="例如: every 30m 或 daily 09:00"
                      className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 font-mono text-[11px] text-zinc-200 focus:outline-none"
                    />
                    <button
                      onClick={() => void submitReschedule()}
                      className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-zinc-950 hover:bg-amber-400"
                    >
                      应用新周期
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {selectedLog && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-mono text-zinc-300">任务 #{selectedLog.id} 日志</span>
              <button
                onClick={() => setSelectedLog(null)}
                className="text-[11px] text-zinc-500 hover:text-zinc-300"
              >
                关闭
              </button>
            </div>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-zinc-300">
              {selectedLog.text}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

import { AlertCircle, Clock, CornerDownRight, Loader2, OctagonX, PauseCircle, Terminal } from "lucide-react";
import { useWorkbench } from "../../state/workbench.tsx";
import type { LiveState, NestedToolSlot, ToolSlot } from "../../types/kernel.ts";

function extractMessageText(message: NonNullable<LiveState["generation"]>["message"]): {
  thinking: string;
  text: string;
} {
  if (!message) return { thinking: "", text: "" };
  const content = message.content;
  if (typeof content === "string") return { thinking: "", text: content };
  if (!Array.isArray(content)) return { thinking: "", text: "" };

  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  for (const part of content as Array<Record<string, unknown>>) {
    if (part["type"] === "thinking" && typeof part["thinking"] === "string") {
      thinkingParts.push(part["thinking"]);
    } else if (part["type"] === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
    }
  }
  return {
    thinking: thinkingParts.join("\n"),
    text: textParts.join("\n"),
  };
}

function statusBadge(status: ToolSlot["status"]) {
  switch (status) {
    case "running":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "waiting":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "sleeping":
      return "bg-violet-500/15 text-violet-300 border-violet-500/30";
    case "done":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    default:
      return "bg-zinc-800 text-zinc-400 border-zinc-700";
  }
}

export function LiveRunCard({ live }: { live: LiveState }) {
  const { interruptTool } = useWorkbench();

  const hasContent =
    live.run ||
    live.generation ||
    (live.tools && live.tools.length > 0) ||
    (live.compactions && live.compactions.length > 0) ||
    live.runFailure ||
    live.compactionFailure;

  if (!hasContent) return null;

  const { thinking, text } = extractMessageText(live.generation?.message);

  // Build parentTaskId -> NestedToolSlot[] map
  const nestedByParent = new Map<number, NestedToolSlot[]>();
  for (const n of live.nestedTools ?? []) {
    const list = nestedByParent.get(n.parentTaskId) ?? [];
    list.push(n);
    nestedByParent.set(n.parentTaskId, list);
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
      {/* Run Header */}
      {live.run && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2 text-xs">
          <div className="flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
            <span className="font-medium text-zinc-200">
              Run #{live.run.taskId} · 第 {live.run.turns + 1} 轮
            </span>
            {live.run.afterRun && (
              <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                afterRun 钩子执行中 ({live.run.afterRun.tasks?.length ?? 0})
              </span>
            )}
            {live.run.yield && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                onYield 裁决中
              </span>
            )}
          </div>
          {live.generation && (
            <span className="font-mono text-[10px] text-zinc-500">
              attempt #{live.generation.attempt}
            </span>
          )}
        </div>
      )}

      {/* Compactions */}
      {live.compactions?.map((c) => (
        <div
          key={c.taskId}
          className="flex items-center justify-between rounded-md border border-indigo-500/30 bg-indigo-950/20 px-2.5 py-1.5 text-xs text-indigo-200"
        >
          <span>
            上下文压缩中 ({c.trigger}) · {c.blocking ? "阻塞当前生成" : "后台进行"} · attempt #{c.attempt}
          </span>
          {c.retry && (
            <span className="font-mono text-[10px] text-amber-300">
              重试于 {new Date(c.retry.at).toLocaleTimeString()}
            </span>
          )}
        </div>
      ))}

      {/* Retry / Deferred Backoff */}
      {live.generation?.retry && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-950/20 px-2.5 py-2 text-xs text-amber-200">
          <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div>
            <div className="font-medium">
              模型调用退避重试中 · 下次尝试 {new Date(live.generation.retry.at).toLocaleTimeString()}
            </div>
            <div className="mt-0.5 text-[11px] text-amber-300/80">{live.generation.retry.error}</div>
          </div>
        </div>
      )}

      {live.generation?.deferred && (
        <div className="flex items-center gap-2 rounded-md border border-sky-500/30 bg-sky-950/20 px-2.5 py-1.5 text-xs text-sky-200">
          <PauseCircle className="h-3.5 w-3.5" />
          <span>
            Provider 异步响应轮询中 · 下次轮询 {new Date(live.generation.deferred.pollAt).toLocaleTimeString()}
          </span>
        </div>
      )}

      {/* Partial Thinking / Text */}
      {thinking && (
        <details className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
          <summary className="cursor-pointer select-none font-medium text-zinc-400">
            思考过程 (流式)
          </summary>
          <pre className="mt-2 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-zinc-400">
            {thinking}
          </pre>
        </details>
      )}

      {text && (
        <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-100">{text}</div>
      )}

      {/* Tool Slots & Nested Tool Tree */}
      {live.tools && live.tools.length > 0 && (
        <div className="space-y-1.5 pt-1">
          {live.tools.map((slot) => {
            const nested = slot.taskId !== undefined ? nestedByParent.get(slot.taskId) ?? [] : [];
            return (
              <div
                key={slot.callId}
                className="rounded-lg border border-zinc-800 bg-zinc-950/80 p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal className="h-3.5 w-3.5 text-zinc-400" />
                    <span className="font-mono font-medium text-zinc-200">{slot.name}</span>
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] ${statusBadge(slot.status)}`}>
                      {slot.status}
                    </span>
                    {slot.taskId !== undefined && (
                      <span className="font-mono text-[10px] text-zinc-500">task #{slot.taskId}</span>
                    )}
                  </div>
                  {slot.status === "running" && (
                    <button
                      onClick={() => void interruptTool(slot.callId)}
                      className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-300 ring-1 ring-rose-500/30 hover:bg-rose-500/25"
                    >
                      <OctagonX className="h-3 w-3" /> 中断工具
                    </button>
                  )}
                </div>

                {slot.output && (
                  <pre className="mt-2 max-h-40 overflow-auto rounded bg-zinc-900/90 p-2 font-mono text-[11px] leading-relaxed text-zinc-300">
                    {slot.output}
                    {slot.droppedBytes ? `\n… (已截断 ${slot.droppedBytes} bytes)` : ""}
                  </pre>
                )}

                {slot.diagnostics && slot.diagnostics.length > 0 && (
                  <div className="mt-1.5 space-y-1">
                    {slot.diagnostics.map((d, idx) => (
                      <div key={idx} className="text-[11px] text-amber-300">
                        [{d.severity ?? "diag"}] {d.message}
                      </div>
                    ))}
                  </div>
                )}

                {nested.length > 0 && (
                  <div className="mt-2 space-y-1 border-l border-zinc-800 pl-3">
                    {nested.map((child) => (
                      <div key={child.callId} className="flex items-center justify-between text-[11px]">
                        <div className="flex items-center gap-1.5 text-zinc-300">
                          <CornerDownRight className="h-3 w-3 text-zinc-500" />
                          <span className="font-mono">{child.name}</span>
                          <span className={`rounded border px-1 py-0 text-[9px] ${statusBadge(child.status)}`}>
                            {child.status}
                          </span>
                        </div>
                        {child.summary && (
                          <span className={child.summary.isError ? "text-rose-400" : "text-zinc-500"}>
                            {child.summary.durationMs !== undefined ? `${child.summary.durationMs}ms` : ""}
                            {child.summary.error ? ` · ${child.summary.error}` : ""}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Failures */}
      {live.runFailure && (
        <div className="flex items-start gap-2 rounded-md border border-rose-500/40 bg-rose-950/25 px-3 py-2 text-xs text-rose-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div>
            <div className="font-semibold">Run 异常结束: {live.runFailure.reason}</div>
            {live.runFailure.detail && (
              <div className="mt-0.5 text-[11px] text-rose-300/90">{live.runFailure.detail}</div>
            )}
          </div>
        </div>
      )}

      {live.compactionFailure && (
        <div className="rounded-md border border-rose-500/30 bg-rose-950/20 px-3 py-1.5 text-xs text-rose-200">
          压缩失败 ({live.compactionFailure.trigger}): {live.compactionFailure.error}
        </div>
      )}
    </div>
  );
}

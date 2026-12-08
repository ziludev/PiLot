import { useState } from "react";
import { CornerDownLeft, FastForward, ListPlus, RotateCcw, Square } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";

function inboxPreview(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text?: unknown }).text ?? "") : ""))
      .join(" ")
      .trim();
  }
  return JSON.stringify(content);
}

export function InboxComposer() {
  const { selectedConversationId, conversationView, refreshGlobal } = useWorkbench();
  const [text, setText] = useState("");
  const [whenBusy, setWhenBusy] = useState<"steer" | "followUp">("steer");
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  if (selectedConversationId === null) return null;

  const live = conversationView?.docs["pi.live"];
  const inbox = conversationView?.docs["pi.inbox"];
  const isBusy = Boolean(live?.run);
  const queued = inbox?.items ?? [];

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setLocalError(null);
    try {
      const requestId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await api.submit({
        conversationId: selectedConversationId,
        text: trimmed,
        whenBusy: isBusy ? whenBusy : undefined,
        requestId,
      });
      setText("");
      void refreshGlobal();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border-t border-zinc-800/80 bg-zinc-950/95 px-4 py-3">
      <div className="mx-auto max-w-4xl space-y-2">
        {/* Durable Inbox Queue Pills */}
        {queued.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="font-mono text-[10px] text-zinc-500">pi.inbox 等待边界 ({queued.length}):</span>
            {queued.map((item) => (
              <span
                key={item.id}
                className={`inline-flex max-w-xs items-center gap-1 truncate rounded-full border px-2 py-0.5 ${
                  item.mode === "steer"
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                    : "border-sky-500/40 bg-sky-500/10 text-sky-200"
                }`}
              >
                <span className="font-mono text-[9px] uppercase">{item.mode}</span>
                <span className="truncate">
                  {item.mode === "write" ? "entry write" : inboxPreview(item.content)}
                </span>
              </span>
            ))}
          </div>
        )}

        {localError && <div className="text-xs text-rose-400">{localError}</div>}

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-2 focus-within:border-amber-500/50">
          <textarea
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              isBusy
                ? `会话执行中：按 Enter 以 ${whenBusy === "steer" ? "Steer (插队引导)" : "Follow-up (排队追加)"} 投递...`
                : "输入指令（Enter 发送，Shift+Enter 换行）..."
            }
            className="w-full resize-none bg-transparent px-2 py-1 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
          />

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/70 pt-2">
            <div className="flex items-center gap-1.5">
              {isBusy ? (
                <div className="inline-flex rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setWhenBusy("steer")}
                    className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition ${
                      whenBusy === "steer" ? "bg-amber-500/20 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <FastForward className="h-3 w-3" /> Steer 插队
                  </button>
                  <button
                    type="button"
                    onClick={() => setWhenBusy("followUp")}
                    className={`inline-flex items-center gap-1 rounded px-2 py-0.5 transition ${
                      whenBusy === "followUp" ? "bg-sky-500/20 text-sky-300" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <ListPlus className="h-3 w-3" /> Follow-up 排队
                  </button>
                </div>
              ) : (
                <span className="font-mono text-[10px] text-zinc-500">就绪 · 空闲边界</span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {isBusy && (
                <button
                  type="button"
                  onClick={() => void api.abort(selectedConversationId)}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-200 hover:bg-rose-500/25"
                >
                  <Square className="h-3 w-3 fill-current" /> 中止 Run
                </button>
              )}
              <button
                type="button"
                onClick={() => void api.reset(selectedConversationId)}
                title="开启新上下文（写入 ResetEntry）"
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
              >
                <RotateCcw className="h-3 w-3" /> Reset
              </button>
              <button
                type="button"
                disabled={submitting || text.trim().length === 0}
                onClick={() => void handleSubmit()}
                className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <CornerDownLeft className="h-3.5 w-3.5" />
                {isBusy ? (whenBusy === "steer" ? "Steer" : "Queue") : "发送"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

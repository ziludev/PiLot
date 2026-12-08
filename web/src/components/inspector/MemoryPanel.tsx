import { useEffect, useState } from "react";
import { Brain, Check, FileLock2, Sparkles } from "lucide-react";
import { api, type CuratorSuggestion, type MemoryNote } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";

function NoteGroup({ title, notes }: { title: string; notes: MemoryNote[] }) {
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
        <span>{title}</span>
        <span className="font-mono text-[10px] text-zinc-500">{notes.length}</span>
      </div>
      {notes.length === 0 ? (
        <div className="rounded border border-zinc-800/60 bg-zinc-900/20 px-2.5 py-2 text-[11px] text-zinc-500">
          暂无记录
        </div>
      ) : (
        <div className="space-y-1.5">
          {notes.map((n, idx) => (
            <div
              key={`${n.at}-${idx}`}
              className="rounded-md border border-zinc-800/80 bg-zinc-900/50 p-2 text-[11px]"
            >
              <div className="text-zinc-200">{n.text}</div>
              <div className="mt-1 flex items-center justify-between font-mono text-[9px] text-zinc-500">
                <span>{n.source ?? "agent"}</span>
                <span>{n.at.slice(0, 10)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function MemoryPanel({
  conversationId,
  refreshKey,
}: {
  conversationId: number;
  refreshKey: number;
}) {
  const { conversationView } = useWorkbench();
  const [memory, setMemory] = useState<{
    global: MemoryNote[];
    work: MemoryNote[];
    chat: MemoryNote[];
  }>({ global: [], work: [], chat: [] });
  const [suggestions, setSuggestions] = useState<CuratorSuggestion[]>([]);
  const [curating, setCurating] = useState(false);

  const load = async () => {
    const res = await api.getMemory(conversationId).catch(() => ({
      global: [],
      work: [],
      chat: [],
    }));
    setMemory(res);
  };

  useEffect(() => {
    void load();
  }, [conversationId, refreshKey]);

  const contractPaths = (
    conversationView?.docs["app.contract"] as { paths?: string[] } | undefined
  )?.paths;

  const handleCurate = async () => {
    setCurating(true);
    try {
      const res = await api.curateMemory(24);
      setSuggestions(res.suggestions ?? []);
    } finally {
      setCurating(false);
    }
  };

  const handleApplyAll = async () => {
    if (suggestions.length === 0) return;
    await api.applyMemory(suggestions);
    setSuggestions([]);
    await load();
  };

  return (
    <div className="space-y-4">
      {/* Frozen Contract Files */}
      {contractPaths && contractPaths.length > 0 && (
        <section>
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
            <FileLock2 className="h-3.5 w-3.5" />
            <span>冻结契约文件 ({contractPaths.length})</span>
          </div>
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
        </section>
      )}

      {/* Curator */}
      <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-200">
            <Brain className="h-3.5 w-3.5 text-amber-400" />
            记忆提炼 (Curator)
          </span>
          <button
            disabled={curating}
            onClick={() => void handleCurate()}
            className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
          >
            <Sparkles className="h-3 w-3 text-amber-400" />
            {curating ? "分析中..." : "提炼近 24h"}
          </button>
        </div>
        {suggestions.length > 0 && (
          <div className="mt-2 space-y-1.5">
            {suggestions.map((s, idx) => (
              <div key={idx} className="rounded bg-zinc-950/70 p-2 text-[11px]">
                <div className="font-mono text-[9px] text-amber-300">
                  {s.scope} · {s.action}
                </div>
                <div className="mt-0.5 text-zinc-200">{s.text}</div>
              </div>
            ))}
            <button
              onClick={() => void handleApplyAll()}
              className="inline-flex w-full items-center justify-center gap-1 rounded bg-emerald-600/80 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
            >
              <Check className="h-3.5 w-3.5" /> 采纳全部建议 ({suggestions.length})
            </button>
          </div>
        )}
      </section>

      <NoteGroup title="当前会话记忆 (ChatMemory)" notes={memory.chat} />
      <NoteGroup title="工作区记忆 (WorkMemory)" notes={memory.work} />
      <NoteGroup title="全局记忆 (GlobalMemory)" notes={memory.global} />
    </div>
  );
}

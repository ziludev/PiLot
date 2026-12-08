import { Activity, AlertTriangle, Cpu, DollarSign, OctagonX, Radio } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useWorkbench } from "../../state/workbench.tsx";

export function TelemetryBar() {
  const {
    health,
    watchStatus,
    activeTools,
    bridgeState,
    models,
    selectedConversationId,
    conversationView,
    interruptTool,
    error,
  } = useWorkbench();

  const currentModel = conversationView?.docs["pi.agent"]?.model;
  const totalCost = bridgeState?.usage?.total?.cost ?? 0;
  const cacheHit = bridgeState?.cache?.hitRate;

  return (
    <footer className="flex h-8 shrink-0 items-center justify-between border-t border-zinc-800/80 bg-zinc-950 px-3 font-mono text-[11px] text-zinc-400">
      <div className="flex items-center gap-3">
        <span className="flex items-center gap-1.5">
          <span
            className={`h-2 w-2 rounded-full ${
              health === null
                ? "bg-zinc-500"
                : health?.sessionDead
                  ? "bg-rose-500"
                  : health?.ok !== false
                    ? "bg-emerald-500"
                    : "bg-amber-500"
            }`}
          />
          <span>
            {health === null
              ? "Kernel Unknown"
              : health?.sessionDead
                ? "Session Dead"
                : "Kernel Online"}
          </span>
        </span>

        <span className="flex items-center gap-1 text-zinc-500">
          <Radio className="h-3 w-3" />
          WS: {watchStatus}
        </span>

        {activeTools.length > 0 && (
          <span className="flex items-center gap-1.5 text-sky-300">
            <Activity className="h-3 w-3" />
            <span>活跃工具 ({activeTools.length})</span>
            <button
              onClick={() => void interruptTool(activeTools[0]!.callId)}
              className="inline-flex items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0 text-[10px] text-rose-300 hover:bg-rose-500/30"
            >
              <OctagonX className="h-2.5 w-2.5" /> 中断
            </button>
          </span>
        )}

        {error && (
          <span className="flex items-center gap-1 text-rose-400">
            <AlertTriangle className="h-3 w-3" />
            <span className="max-w-xs truncate">{error}</span>
          </span>
        )}
      </div>

      <div className="flex items-center gap-3">
        {selectedConversationId !== null && models.length > 0 && (
          <label className="flex items-center gap-1.5">
            <Cpu className="h-3 w-3 text-zinc-500" />
            <select
              value={
                currentModel?.provider && (currentModel.id || currentModel.modelId)
                  ? `${currentModel.provider}:${currentModel.id ?? currentModel.modelId}`
                  : ""
              }
              onChange={(e) => {
                const [provider, modelId] = e.target.value.split(":");
                if (provider && modelId) {
                  void api.setModel(selectedConversationId, provider, modelId);
                }
              }}
              className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 focus:outline-none"
            >
              <option value="">默认模型</option>
              {models.map((m) => (
                <option key={`${m.provider}:${m.id}`} value={`${m.provider}:${m.id}`}>
                  {m.provider}/{m.id}
                </option>
              ))}
            </select>
          </label>
        )}

        {cacheHit !== undefined && (
          <span className="text-zinc-500">Cache {(cacheHit * 100).toFixed(0)}%</span>
        )}

        <span className="flex items-center gap-0.5 text-zinc-300">
          <DollarSign className="h-3 w-3 text-zinc-500" />
          {totalCost.toFixed(4)}
        </span>
      </div>
    </footer>
  );
}

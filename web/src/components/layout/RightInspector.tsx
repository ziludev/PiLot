import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useWorkbench } from "../../state/workbench.tsx";
import { DeliveryPanel } from "../inspector/DeliveryPanel.tsx";
import { MemoryPanel } from "../inspector/MemoryPanel.tsx";
import { SubagentPanel } from "../inspector/SubagentPanel.tsx";

export function RightInspector() {
  const { selectedConversationId, inspectorOpen, inspectorTab, setInspectorTab } = useWorkbench();
  const [refreshKey, setRefreshKey] = useState(0);

  if (!inspectorOpen) return null;

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-zinc-800/80 bg-zinc-950/90">
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-2.5 py-2">
        <div className="flex gap-1">
          <button
            onClick={() => setInspectorTab("delivery")}
            className={`rounded px-2 py-1 text-[11px] font-medium ${
              inspectorTab === "delivery"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            交付 & Git
          </button>
          <button
            onClick={() => setInspectorTab("subagents")}
            className={`rounded px-2 py-1 text-[11px] font-medium ${
              inspectorTab === "subagents"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            协作 & 契约
          </button>
          <button
            onClick={() => setInspectorTab("memory")}
            className={`rounded px-2 py-1 text-[11px] font-medium ${
              inspectorTab === "memory"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            记忆
          </button>
        </div>
        {selectedConversationId !== null && (
          <button
            onClick={() => setRefreshKey((k) => k + 1)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            title="刷新"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {selectedConversationId === null ? (
          <div className="text-zinc-500">未选择会话</div>
        ) : inspectorTab === "delivery" ? (
          <DeliveryPanel conversationId={selectedConversationId} refreshKey={refreshKey} />
        ) : inspectorTab === "subagents" ? (
          <SubagentPanel conversationId={selectedConversationId} refreshKey={refreshKey} />
        ) : (
          <MemoryPanel conversationId={selectedConversationId} refreshKey={refreshKey} />
        )}
      </div>
    </aside>
  );
}

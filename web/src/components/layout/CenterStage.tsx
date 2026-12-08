import { PanelRightClose, PanelRightOpen } from "lucide-react";
import { useWorkbench } from "../../state/workbench.tsx";
import { GovernanceConsole } from "../ops/GovernanceConsole.tsx";
import { ApprovalsBanner } from "../stream/ApprovalsBanner.tsx";
import { ExecutionStream } from "../stream/ExecutionStream.tsx";
import { InboxComposer } from "../stream/InboxComposer.tsx";
import { TaskGraphConsole } from "../tasks/TaskGraphConsole.tsx";

export function CenterStage() {
  const {
    centerMode,
    selectedSurface,
    selectedConversationId,
    conversationView,
    inspectorOpen,
    setInspectorOpen,
  } = useWorkbench();

  const usageCost =
    conversationView?.docs["pi.usage"]?.total?.cost ??
    conversationView?.docs["pi.usage"]?.cost ??
    selectedSurface?.cost;

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-zinc-950">
      {/* Top Context Header */}
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-800/80 px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {centerMode === "stream" ? (
            selectedConversationId !== null ? (
              <>
                <span className="truncate text-xs font-semibold text-zinc-100">
                  {selectedSurface?.title || `会话 #${selectedConversationId}`}
                </span>
                <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                  #{selectedConversationId}
                </span>
                {usageCost !== undefined && (
                  <span className="font-mono text-[10px] text-zinc-500">
                    ${Number(usageCost).toFixed(4)}
                  </span>
                )}
              </>
            ) : (
              <span className="text-xs text-zinc-500">未选择会话</span>
            )
          ) : centerMode === "tasks" ? (
            <span className="text-xs font-semibold text-zinc-100">任务图与后台自治</span>
          ) : (
            <span className="text-xs font-semibold text-zinc-100">系统治理与可观测</span>
          )}
        </div>

        <button
          onClick={() => setInspectorOpen(!inspectorOpen)}
          className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
        >
          {inspectorOpen ? (
            <>
              <PanelRightClose className="h-3.5 w-3.5" /> 收起检视
            </>
          ) : (
            <>
              <PanelRightOpen className="h-3.5 w-3.5" /> 展开检视
            </>
          )}
        </button>
      </header>

      {/* Center Body */}
      {centerMode === "stream" && (
        <>
          <ExecutionStream />
          <ApprovalsBanner />
          <InboxComposer />
        </>
      )}

      {centerMode === "tasks" && <TaskGraphConsole />}

      {centerMode === "ops" && <GovernanceConsole />}
    </main>
  );
}

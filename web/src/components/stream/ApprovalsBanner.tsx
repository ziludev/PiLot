import { Check, ShieldAlert, X } from "lucide-react";
import { useWorkbench } from "../../state/workbench.tsx";

export function ApprovalsBanner() {
  const { approvals, selectedConversationId, resolveApproval } = useWorkbench();

  const scoped = approvals.filter(
    (a) => a.conversationId === undefined || a.conversationId === selectedConversationId,
  );
  if (scoped.length === 0) return null;

  return (
    <div className="border-t border-amber-500/30 bg-amber-950/25 px-4 py-2.5">
      <div className="mx-auto max-w-4xl space-y-2">
        {scoped.map((app) => (
          <div
            key={app.callId}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-zinc-900/95 px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>等待工具审批</span>
                <code className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] text-amber-200">
                  {app.tool}
                </code>
              </div>
              <p className="mt-1 truncate text-xs text-zinc-300">{app.summary}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {app.options?.map((opt) => (
                <button
                  key={opt}
                  onClick={() => void resolveApproval(app.callId, true, opt)}
                  className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 ring-1 ring-zinc-700 hover:bg-zinc-700"
                >
                  {opt}
                </button>
              ))}
              <button
                onClick={() => void resolveApproval(app.callId, true, undefined, true)}
                className="rounded-md bg-emerald-700/40 px-2.5 py-1 text-xs font-medium text-emerald-200 ring-1 ring-emerald-500/40 hover:bg-emerald-700/60"
              >
                本会话放行
              </button>
              <button
                onClick={() => void resolveApproval(app.callId, true)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
              >
                <Check className="h-3.5 w-3.5" /> 允许
              </button>
              <button
                onClick={() => void resolveApproval(app.callId, false)}
                className="inline-flex items-center gap-1 rounded-md bg-rose-600/90 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-500"
              >
                <X className="h-3.5 w-3.5" /> 拒绝
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

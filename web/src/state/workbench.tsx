import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { watchConversation, type WatchStatus } from "../lib/ws.ts";
import type {
  ActiveToolCall,
  BridgeState,
  ConversationView,
  HealthReport,
  ModelOption,
  OutboxSnapshot,
  PendingApproval,
  WireSurface,
} from "../types/kernel.ts";

export type CenterMode = "stream" | "tasks" | "ops";
export type InspectorTab = "delivery" | "subagents" | "memory";

type WorkbenchContextValue = {
  bridgeState: BridgeState | null;
  approvals: PendingApproval[];
  outbox: OutboxSnapshot;
  health: HealthReport | null;
  activeTools: ActiveToolCall[];
  models: ModelOption[];
  selectedConversationId: number | null;
  selectedSurface: WireSurface | null;
  selectConversation: (id: number) => void;
  conversationView: ConversationView | null;
  watchStatus: WatchStatus;
  centerMode: CenterMode;
  setCenterMode: (mode: CenterMode) => void;
  inspectorOpen: boolean;
  setInspectorOpen: (open: boolean) => void;
  inspectorTab: InspectorTab;
  setInspectorTab: (tab: InspectorTab) => void;
  error: string | null;
  refreshGlobal: () => Promise<void>;
  createNewConversation: (projectId?: string) => Promise<void>;
  resolveApproval: (callId: string, approved: boolean, pick?: string, grantSession?: boolean) => Promise<void>;
  interruptTool: (callId: string) => Promise<void>;
};

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const [bridgeState, setBridgeState] = useState<BridgeState | null>(null);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [outbox, setOutbox] = useState<OutboxSnapshot>({ pending: [], dead: [] });
  const [health, setHealth] = useState<HealthReport | null>(null);
  const [activeTools, setActiveTools] = useState<ActiveToolCall[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<number | null>(null);
  const [conversationView, setConversationView] = useState<ConversationView | null>(null);
  const [watchStatus, setWatchStatus] = useState<WatchStatus>("closed");
  const [centerMode, setCenterMode] = useState<CenterMode>("stream");
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("delivery");
  const [error, setError] = useState<string | null>(null);

  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selectedConversationId;

  const refreshGlobal = useCallback(async () => {
    try {
      const [stateRes, approvalsRes, outboxRes, healthRes, toolsRes] = await Promise.all([
        api.getState(),
        api.getApprovals().catch(() => ({ approvals: [] })),
        api.getOutbox().catch(() => ({ pending: [], dead: [] })),
        api.getHealth().catch(() => null),
        api.getActiveTools().catch(() => ({ tools: [] })),
      ]);
      setBridgeState(stateRes);
      setApprovals(approvalsRes.approvals);
      setOutbox(outboxRes);
      setHealth(healthRes);
      setActiveTools(toolsRes.tools ?? []);
      setError(null);

      if (selectedRef.current === null && stateRes.surfaces.length > 0) {
        const firstActive = stateRes.surfaces.find((s) => !s.archived) ?? stateRes.surfaces[0];
        if (firstActive) setSelectedConversationId(firstActive.conversationId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshGlobal();
    void api
      .getModels()
      .then((res) => setModels(res.models))
      .catch(() => {});
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshGlobal();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshGlobal]);

  useEffect(() => {
    if (selectedConversationId === null) {
      setConversationView(null);
      setWatchStatus("closed");
      return;
    }
    const stop = watchConversation(selectedConversationId, {
      onView: (view) => setConversationView(view),
      onStatus: (status) => setWatchStatus(status),
      onError: (msg) => setError(msg),
    });
    return stop;
  }, [selectedConversationId]);

  const selectConversation = useCallback((id: number) => {
    setSelectedConversationId(id);
    setCenterMode("stream");
  }, []);

  const createNewConversation = useCallback(
    async (projectId?: string) => {
      const res = await api.createConversation(projectId);
      await refreshGlobal();
      setSelectedConversationId(res.conversationId);
      setCenterMode("stream");
    },
    [refreshGlobal],
  );

  const resolveApproval = useCallback(
    async (callId: string, approved: boolean, pick?: string, grantSession?: boolean) => {
      await api.resolveApproval(callId, approved, pick, grantSession);
      await refreshGlobal();
    },
    [refreshGlobal],
  );

  const interruptTool = useCallback(
    async (callId: string) => {
      await api.interruptTool(callId);
      await refreshGlobal();
    },
    [refreshGlobal],
  );

  const selectedSurface =
    bridgeState?.surfaces.find((s) => s.conversationId === selectedConversationId) ?? null;

  return (
    <WorkbenchContext.Provider
      value={{
        bridgeState,
        approvals,
        outbox,
        health,
        activeTools,
        models,
        selectedConversationId,
        selectedSurface,
        selectConversation,
        conversationView,
        watchStatus,
        centerMode,
        setCenterMode,
        inspectorOpen,
        setInspectorOpen,
        inspectorTab,
        setInspectorTab,
        error,
        refreshGlobal,
        createNewConversation,
        resolveApproval,
        interruptTool,
      }}
    >
      {children}
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error("useWorkbench must be used inside WorkbenchProvider");
  return ctx;
}

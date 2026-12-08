import type {
  ActiveToolCall,
  BridgeState,
  HealthReport,
  ModelOption,
  OutboxSnapshot,
  PendingApproval,
  StageReport,
  WireTask,
} from "../types/kernel.ts";

let authToken = localStorage.getItem("pilot.token") ?? "";

export function bridgeHttpBase(): string {
  const override = localStorage.getItem("pilot.bridgeUrl");
  if (override) return override.replace(/\/+$/, "");
  if (import.meta.env.DEV) return "";
  if (window.location.port === "8787") return "";
  return "http://127.0.0.1:8787";
}

export function bridgeWsBase(): string {
  const httpBase = bridgeHttpBase();
  if (httpBase) return httpBase.replace(/^http/, "ws");
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}`;
}

export function getBridgeUrl(): string {
  return localStorage.getItem("pilot.bridgeUrl") ?? "";
}

export function setBridgeUrl(url: string): void {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (trimmed) localStorage.setItem("pilot.bridgeUrl", trimmed);
  else localStorage.removeItem("pilot.bridgeUrl");
}

export function getAuthToken(): string {
  return authToken;
}

export function setAuthToken(token: string): void {
  authToken = token;
  if (token) localStorage.setItem("pilot.token", token);
  else localStorage.removeItem("pilot.token");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type") && init?.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (authToken) {
    headers.set("authorization", `Bearer ${authToken}`);
  }
  const res = await fetch(`${bridgeHttpBase()}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) message = parsed.error;
    } catch {
      if (text) message = text;
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export type MemoryNote = {
  at: string;
  text: string;
  source?: string;
  expires?: string;
};

export type CuratorSuggestion = {
  scope: string;
  action: string;
  text: string;
  reason?: string;
};

export type ExtensionRow = {
  name: string;
  enabled: boolean;
  description?: string;
  builtin?: boolean;
};

export type AccessChatRow = {
  chatId: string;
  level: "closed" | "owner" | "group";
  conversationId?: number;
  title?: string;
  chatName?: string;
  chatOwner?: string;
  members?: number;
};

export type AuditEvent = {
  at?: number;
  kind?: string;
  actor?: string;
  detail?: string;
  [key: string]: unknown;
};

export type UsageDay = {
  date: string;
  cost: number;
  tokens: number;
};

export const api = {
  getState: () => request<BridgeState>("/api/state"),
  getHealth: () => request<HealthReport>("/api/health"),
  getApprovals: () => request<{ approvals: PendingApproval[] }>("/api/approvals"),
  resolveApproval: (callId: string, approved: boolean, pick?: string, grantSession?: boolean) =>
    request<{ ok: boolean }>("/api/approvals", {
      method: "POST",
      body: JSON.stringify({ callId, approved, pick, all: grantSession }),
    }),
  getOutbox: () => request<OutboxSnapshot>("/api/outbox"),
  retryOutbox: (id?: string) =>
    request<{ ok: boolean }>("/api/outbox/retry", {
      method: "POST",
      body: JSON.stringify(id ? { id } : {}),
    }),
  dropOutbox: (id?: string) =>
    request<{ ok: boolean }>("/api/outbox/drop", {
      method: "POST",
      body: JSON.stringify(id ? { id } : {}),
    }),
  createConversation: (projectId?: string) =>
    request<{ surfaceId: string; conversationId: number }>("/api/conversations", {
      method: "POST",
      body: JSON.stringify(projectId ? { projectId } : {}),
    }),
  submit: (params: {
    conversationId: number;
    text: string;
    whenBusy?: "steer" | "followUp";
    requestId?: string;
  }) =>
    request<{ ok: boolean; submissionId?: number }>("/api/submit", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  abort: (conversationId: number) =>
    request<{ ok: boolean }>("/api/abort", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),
  reset: (conversationId: number) =>
    request<{ ok: boolean }>("/api/reset", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),
  getTasks: () => request<{ tasks: WireTask[] }>("/api/tasks"),
  getTaskLog: (id: number) =>
    request<{ lines?: string[]; log?: string }>(`/api/task/log?id=${id}`),
  cancelTask: (id: number) =>
    request<{ ok: boolean }>("/api/task/cancel", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  rescheduleTask: (id: number, schedule: string) =>
    request<{ ok: boolean; id?: number }>("/api/task/reschedule", {
      method: "POST",
      body: JSON.stringify({ id, schedule }),
    }),
  getActiveTools: () => request<{ tools: ActiveToolCall[] }>("/api/tools/active"),
  interruptTool: (callId: string) =>
    request<{ ok: boolean }>("/api/task/interrupt-tool", {
      method: "POST",
      body: JSON.stringify({ callId }),
    }),
  getStages: (conversationId: number) =>
    request<StageReport>(`/api/stages?conversationId=${conversationId}`),
  getChanges: (conversationId: number) =>
    request<{
      branch?: string;
      workspace?: string;
      files?: Array<{ path: string; status: string }>;
      diff?: string;
    }>(`/api/changes?conversationId=${conversationId}`),
  commitChanges: (conversationId: number, message: string) =>
    request<{ head?: string }>("/api/commit", {
      method: "POST",
      body: JSON.stringify({ conversationId, message }),
    }),
  mergeWorktree: (conversationId: number) =>
    request<{ status: string; message?: string }>("/api/merge", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),
  getMr: (conversationId: number) =>
    request<{ mr?: { iid?: number; title?: string; state?: string; web_url?: string } | null }>(
      `/api/mr?conversationId=${conversationId}`,
    ),
  createMr: (conversationId: number, title?: string) =>
    request<{ mr?: unknown }>("/api/mr", {
      method: "POST",
      body: JSON.stringify({ conversationId, action: "create", title }),
    }),
  getMemory: (conversationId: number) =>
    request<{ global: MemoryNote[]; work: MemoryNote[]; chat: MemoryNote[] }>(
      `/api/memory?chat=${conversationId}`,
    ),
  curateMemory: (hours = 24) =>
    request<{ suggestions?: CuratorSuggestion[] }>("/api/memory/curate", {
      method: "POST",
      body: JSON.stringify({ hours }),
    }),
  applyMemory: (suggestions: CuratorSuggestion[]) =>
    request<{ ok: boolean; applied?: number }>("/api/memory/apply", {
      method: "POST",
      body: JSON.stringify({ suggestions }),
    }),
  getExtensions: (conversationId: number) =>
    request<{ extensions: ExtensionRow[] }>(`/api/extensions?conversationId=${conversationId}`),
  setExtension: (conversationId: number, name: string, enabled: boolean) =>
    request<{ ok: boolean }>("/api/extensions", {
      method: "POST",
      body: JSON.stringify({ conversationId, name, enabled }),
    }),
  getAccess: () =>
    request<{ chats: AccessChatRow[]; envChats: string[]; ownerChat?: string }>("/api/access"),
  setAccess: (chatId: string, level: "closed" | "owner" | "group") =>
    request<{ chatId: string; level: string }>("/api/access", {
      method: "POST",
      body: JSON.stringify({ chatId, level }),
    }),
  getUsageCalendar: (days = 90) =>
    request<{ days: UsageDay[] }>(`/api/usage-calendar?days=${days}`),
  getAudit: (limit = 50) => request<{ events: AuditEvent[] }>(`/api/audit?limit=${limit}`),
  getModels: () =>
    request<{ models: ModelOption[]; defaultModel?: { provider: string; modelId: string } }>("/api/models"),
  setModel: (conversationId: number, provider: string, modelId: string, thinkingLevel?: string) =>
    request<{ ok: boolean }>("/api/model", {
      method: "POST",
      body: JSON.stringify({ conversationId, provider, modelId, thinkingLevel }),
    }),
  search: (q: string) =>
    request<{ hits: Array<{ conversationId: number; entryId: number; kind: string; snippet: string }> }>(
      `/api/search?q=${encodeURIComponent(q)}`,
    ),
  getGit: (conversationId: number) =>
    request<{
      worktree?: string;
      branch?: string;
      base?: string;
      compareUrl?: string;
      commits?: Array<{ hash: string; subject: string; author?: string; date?: string }>;
    }>(`/api/git?conversationId=${conversationId}`),
  getGitDiff: (conversationId: number, hash: string) =>
    request<{ hash: string; diff: string }>(
      `/api/git/diff?conversationId=${conversationId}&hash=${encodeURIComponent(hash)}`,
    ),
  pushBranch: (conversationId: number) =>
    request<{ status?: string; message?: string }>("/api/git/push", {
      method: "POST",
      body: JSON.stringify({ conversationId }),
    }),
  getPipeline: (conversationId: number) =>
    request<{
      status?: string;
      pipeline?: { id: number; status: string; web_url?: string };
      jobs?: Array<{ id: number; name: string; stage?: string; status: string }>;
    }>(`/api/pipeline?conversationId=${conversationId}`),
  retryPipeline: (conversationId: number, action: "retry" | "cancel", pipelineId?: number, jobId?: number) =>
    request<{ status?: string }>("/api/pipeline", {
      method: "POST",
      body: JSON.stringify({ conversationId, action, pipelineId, jobId }),
    }),
  getJobTrace: (conversationId: number, jobId: number) =>
    request<{ jobId: number; trace?: string; lines?: string[] }>(
      `/api/job?conversationId=${conversationId}&jobId=${jobId}&tail=100`,
    ),
  getWorktrees: (projectId?: string) =>
    request<{
      worktrees: Array<{
        dir: string;
        conversationId: number | null;
        branch: string;
        ahead: number;
        dirty?: boolean;
      }>;
    }>(projectId ? `/api/worktrees?projectId=${encodeURIComponent(projectId)}` : "/api/worktrees"),
  adoptWorktree: (dir: string, projectId?: string) =>
    request<{ conversationId: number; surfaceId: string; dir: string; branch: string }>(
      "/api/worktrees/adopt",
      {
        method: "POST",
        body: JSON.stringify({ dir, projectId }),
      },
    ),
  pruneWorktrees: () =>
    request<{ removed?: number; kept?: number }>("/api/worktrees/prune", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getProjects: () =>
    request<{ projects: Array<{ id: string; name: string; path: string; builtin?: boolean }> }>(
      "/api/projects",
    ),
  addProject: (path: string) =>
    request<{ status: string; project?: { id: string; name: string; path: string }; error?: string }>(
      "/api/projects",
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    ),
  removeProject: (id: string) =>
    request<{ status: string }>("/api/projects/remove", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  getWorkflow: (conversationId: number) =>
    request<{
      conversationId: number;
      workflow: { origin: string; testBase: string; releaseTarget: string; roundLimit: number };
    }>(`/api/workflow?conversationId=${conversationId}`),
  setWorkflow: (
    projectId: string,
    patch: { origin?: string; testBase?: string; releaseTarget?: string; roundLimit?: number },
  ) =>
    request<{ projectId: string; workflow: unknown }>("/api/workflow", {
      method: "POST",
      body: JSON.stringify({ projectId, ...patch }),
    }),
};

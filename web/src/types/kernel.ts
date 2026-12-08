export type JsonObject = Record<string, unknown>;

export type WireSurface = {
  surfaceId: string;
  conversationId: number;
  kind: string;
  threadKey: string | null;
  threadParent: number | null;
  cost: number;
  tokens: number;
  title: string;
  archived: boolean;
  chatType: string | null;
  topic: boolean;
  projectId: string | null;
  lastStop: string | null;
};

export type Project = {
  id: string;
  name: string;
  path: string;
  builtin?: boolean;
  createdAt: number;
};

export type WireTaskSummary = {
  id: number;
  kind: string;
  conversationId: number;
  background: boolean;
  state: string;
  until?: number;
  title?: string;
};

export type WireTask = {
  id: number;
  kind: string;
  conversationId: number;
  owner: number | null;
  background: boolean;
  state: string;
  until: number | null;
  title: string | null;
  startedAt: number | null;
  spend: { cost: number; tokens: number } | null;
};

export type WireEntry = {
  id: number;
  kind: string;
  model: unknown;
  data: unknown;
};

export type ToolDiagnostic = {
  severity?: string;
  message: string;
};

export type SlotProgress = {
  callId: string;
  name: string;
  status: "pending" | "running" | "sleeping" | "waiting" | "done";
  output?: string;
  droppedBytes?: number;
  droppedLines?: number;
  details?: unknown;
  diagnostics?: ToolDiagnostic[];
};

export type ToolSlot = SlotProgress & {
  taskId?: number;
  unoffered?: true;
  entry?: number;
};

export type NestedToolSlot = SlotProgress & {
  parentCallId: string;
  parentTaskId: number;
  taskId: number;
  arguments: JsonObject;
  summary?: {
    isError: boolean;
    durationMs?: number;
    usage?: unknown;
    error?: string;
  };
};

export type CompactionStatus = {
  taskId: number;
  trigger: string;
  blocking: boolean;
  attempt: number;
  retry?: { at: number; error: string };
};

export type CompactionFailure = {
  taskId: number;
  trigger: string;
  error: string;
};

export type RunFailure = {
  taskId: number;
  inputs: number[];
  reason: string;
  detail?: string;
  first?: number;
};

export type LiveRun = {
  taskId: number;
  inputs: number[];
  turns: number;
  first?: number;
  afterRun?: { tasks?: number[] };
  yield?: { answer: number; tasks: number[] };
};

export type LiveState = {
  run?: LiveRun;
  generation?: {
    attempt: number;
    message?: {
      role?: string;
      content?: unknown;
      stopReason?: string;
      errorMessage?: string;
      usage?: { cost?: { total?: number }; totalTokens?: number };
    };
    retry?: { at: number; error: string };
    deferred?: { pollAt: number };
  };
  tools?: ToolSlot[];
  nestedTools?: NestedToolSlot[];
  compactions?: CompactionStatus[];
  compactionFailure?: CompactionFailure;
  runFailure?: RunFailure;
};

export type InboxItem =
  | {
      id: number;
      mode: "steer" | "followUp";
      content: unknown;
      entry?: unknown;
      onAbort?: "keep";
    }
  | {
      id: number;
      mode: "write";
      entry: JsonObject;
    };

export type InboxState = {
  items: InboxItem[];
};

export type ConversationView = {
  conversation: {
    id: number;
    title?: string;
    createdAt?: number;
    [key: string]: unknown;
  };
  entries: WireEntry[];
  before?: number;
  docs: {
    "pi.live"?: LiveState;
    "pi.inbox"?: InboxState;
    "pi.usage"?: {
      total?: { cost?: number; tokens?: number };
      cost?: number;
      tokens?: number;
      [key: string]: unknown;
    };
    "pi.agent"?: {
      model?: { provider?: string; id?: string; modelId?: string };
      thinkingLevel?: string;
      [key: string]: unknown;
    };
    [kind: string]: JsonObject | undefined;
  };
};

export type PendingApproval = {
  callId: string;
  tool: string;
  summary: string;
  createdAt: number;
  options?: string[];
  conversationId?: number;
};

export type OutboxEntry = {
  id: string;
  surfaceId?: string;
  text?: string;
  attempts: number;
  lastError?: string;
  createdAt: number;
  nextAt?: number;
};

export type OutboxSnapshot = {
  pending: OutboxEntry[];
  dead: OutboxEntry[];
};

export type HealthReport = {
  ok: boolean;
  uptimeMs?: number;
  feishu?: { connected?: boolean; [key: string]: unknown };
  toolbox?: { ok?: boolean; [key: string]: unknown };
  sessionDead?: boolean;
  [key: string]: unknown;
};

export type BridgeState = {
  feishu: { connected?: boolean; [key: string]: unknown };
  projects: Project[];
  surfaces: WireSurface[];
  tasks: WireTaskSummary[];
  cache?: { hitRate?: number; cachedTokens?: number; inputTokens?: number };
  usage?: {
    total?: { cost?: number; totalTokens?: number };
    [key: string]: unknown;
  };
};

export type Stage = {
  key: string;
  label: string;
  state: "done" | "active" | "blocked" | "pending";
  detail?: string;
  blockedBy?: string;
  nextAction?: string;
};

export type StageReport = {
  stages: Stage[];
  rounds: number;
  roundLimit: number;
  branch: string;
  target: string;
};

export type ActiveToolCall = {
  callId: string;
  tool: string;
  conversationId?: number;
  startedAt?: number;
};

export type ModelOption = {
  provider: string;
  id: string;
  name?: string;
  thinkingLevels?: string[];
};

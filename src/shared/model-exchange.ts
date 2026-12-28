export type ExchangeAgent = {
  agentId: string;
  purpose?: string;
  modelProfileId?: string;
  invocationId?: string;
  attribution?: unknown;
};

/** Runtime-recorded repeat provenance; never inferred from row order or command names. */
export type GuardEvidence = { priorToolCallId: string; stateRevision: number };

export type ContextSectionEstimate = {
  id: string;
  label: string;
  tokens: number;
  bytes: number;
  includedCount?: number;
  omittedCount?: number;
};

export type ContextManifest = {
  imageCount?: number;
  imageTokenEstimate?: "unavailable";
  numCtx: number;
  budgetTokens: number;
  wireOverheadTokens: number;
  mandatoryTokens: number;
  totalEstimatedTokens: number;
  fits: boolean;
  historyIncludedCount: number;
  historyOmittedCount: number;
  toolEventsCount: number;
  compactedToolCount?: number;
  sections: ContextSectionEstimate[];
  sources?: { id: string; kind: string; audience: string[] }[];
  omissions?: Record<string, number>;
};

export type ModelGenerationSettings = {
  model: string;
  profileId?: string;
  /** Absent on effective settings means the request did not send it (the provider default applied). */
  temperature?: number;
  think?: boolean;
  numCtx?: number;
  keepAlive?: string;
  timeoutMs?: number;
  tools?: boolean;
  hasFormat?: boolean;
};

export type ModelInvocationMetrics = {
  promptTokens: number | null;
  generatedTokens: number | null;
  estimatedPromptTokens: number;
  /** Null when the request sent no num_ctx and no manifest recorded one: the provider default is unknown here. */
  assignedContextWindow: number | null;
  promptBudgetTokens: number;
  contextUtilizationRatio: number;
  utilizationBasis: "provider" | "estimated";
  wallTimeMs: number | null;
  queueWaitMs: number | null;
  loadDurationNs: number | null;
  promptEvalDurationNs: number | null;
  evalDurationNs: number | null;
  totalDurationNs: number | null;
  doneReason: string | null;
};

export type ExchangeTrace = {
  capturePolicy?: "redacted" | "exact";
  id: string;
  order: number;
  createdAt: number;
  kind:
    | "capture_started"
    | "command_input"
    | "command_output"
    | "command_resolution"
    | "workflow_decision"
    | "controller_decision"
    | "stage"
    | "backend_notice"
    | "tool_result"
    | "agent_dispatch"
    | "agent_return";
  capture: "full" | "omitted-limit";
  payload: unknown;
  label?: string;
  spanId?: string;
  parentSpanId?: string;
  agent?: ExchangeAgent;
};

export type ModelExchange = {
  tokenUsage?: import("./token-usage").TokenUsage;
  /** Captured at dispatch so a role change cannot relabel saved chats. */
  remoteFamily?: string;
  capturePolicy?: "redacted" | "exact";
  id: string;
  startedAt: number;
  finishedAt?: number;
  startedOrder?: number;
  finishedOrder?: number;
  agent?: ExchangeAgent;
  status: "running" | "completed" | "incomplete" | "failed" | "timed_out" | "cancelled";
  capture: "full" | "omitted-limit";
  configuredSettings?: ModelGenerationSettings;
  effectiveSettings?: ModelGenerationSettings;
  metrics?: ModelInvocationMetrics;
  contextManifest?: ContextManifest;
  invocation?: {
    id: string;
    agentId: string;
    allowed: unknown;
    discoverable: unknown;
    forbidden: readonly string[];
    attribution?: unknown;
  };
  request: Record<string, unknown> | null;
  response: unknown[];
  httpStatus?: number;
  error?: string;
  errorCode?: string;
};

export type ExchangeInspection = {
  viewPolicy?: "redacted";
  threadId: string;
  messageId: string;
  detailsStatus?: "available" | "expired" | "not_captured";
  requests: ModelExchange[];
  trace?: ExchangeTrace[];
  events: {
    kind: string;
    sequence: number;
    createdAt: number;
    payload: unknown;
    attribution: unknown;
  }[];
};

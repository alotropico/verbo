import type { AgentId, WorkflowAttribution } from "./workflows";

export type InferenceSource = {
  turnId?: string;
  invocationId: string;
  modelProfileId?: string;
  model: string;
  numCtx: number;
  attribution?: WorkflowAttribution;
} & (
  | { work: "foreground"; threadId: string; agentId: AgentId }
  | { work: "background"; threadId?: string; agentId: AgentId | "title" | "welcome" }
);

/** Ollama durations are nanoseconds; application durations are milliseconds. */
export type InferenceMeasurement = InferenceSource & {
  requestId: string;
  startedAt: number;
  status:
    "queued" | "running" | "completed" | "incomplete" | "cancelled" | "failed";
  queueWaitMs?: number;
  wallTimeMs?: number;
  promptTokens?: number;
  generatedTokens?: number;
  loadDurationNs?: number;
  promptEvalDurationNs?: number;
  evalDurationNs?: number;
  totalDurationNs?: number;
};

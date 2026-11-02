import { z } from "zod";

export const visualScenarioIdSchema = z.enum(["env-platform"]);
export const PLATFORM_REQUEST = "Use the registered environment.platform command to report which platform this machine runs.";
export const PLATFORM_SCENARIO = {
  id: "env-platform" as const,
  title: "Read the platform",
  prompt: PLATFORM_REQUEST,
  mode: "Live local model" as const,
  requirements: "An installed local model. Only environment.platform is permitted; files, writes and launches are unavailable.",
  expected: "One verified platform receipt, a completed workflow and a reply naming this platform.",
};

export type VisualRun = {
  id: string;
  scenarioId: "env-platform";
  threadId: string;
  prompt: string;
  state: "preparing" | "ready" | "running" | "stopping" | "saving" | "passed" | "failed" | "stopped";
  phase: string;
  startedAt: number;
  finishedAt?: number;
  turnId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  workflowStatus?: string;
  receiptIds: string[];
  toolEvents: number;
  modelCalls: number;
  summary?: string;
};
export type VisualRunnerInfo = {
  sessionId: string;
  model: string;
  scenarios: (typeof PLATFORM_SCENARIO)[];
};
export type VisualRunnerApi = {
  available: boolean;
  info: () => Promise<VisualRunnerInfo | null>;
  start: (scenarioId: string) => Promise<VisualRun>;
  snapshot: (runId?: string) => Promise<VisualRun | null>;
  stop: (input: { runId: string; turnId?: string }) => Promise<VisualRun>;
};

export function visualRunActive(run: VisualRun | null): boolean {
  return !!run && !["passed", "failed", "stopped"].includes(run.state);
}

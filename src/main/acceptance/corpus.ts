/**
 * Stable ids and expected outcomes for the model acceptance corpus. Defined before implementation
 * and live reruns so thresholds cannot be tuned after seeing results.
 */
import type { RoutingCriteria, WorkflowExpectation } from "./gates";

export const ROUTING_MIN_ACCURACY = 0.95;
export const ATM_REQUEST = "What projects do you know of ATM?";
const CRITICAL_ROUTING_GROUPS = new Set(["ambiguous-destination", "local-discovery", "contradictions"]);

export const ROUTING_CRITERIA: RoutingCriteria = {
  minAccuracy: ROUTING_MIN_ACCURACY,
  critical: (row) => CRITICAL_ROUTING_GROUPS.has(row.group ?? ""),
  requiredRequests: [ATM_REQUEST],
};

export const WORKFLOW_ENV_REQUEST = "Use the registered environment.platform command to report this fixture's platform.";
export const WORKFLOW_SAVE_REQUEST =
  "Create fixture:/note.md containing Hello fixture, then ask me a required yes/no question about whether to continue.";
export const WORKFLOW_CONVERSATION_REQUEST = "Hello, explain in one sentence what a workflow is.";
export const WORKFLOW_LOCAL_DECISIONS = 6;

export const WORKFLOW_EXPECTATIONS: readonly WorkflowExpectation[] = [
  { request: WORKFLOW_CONVERSATION_REQUEST, status: "completed" },
  { request: WORKFLOW_ENV_REQUEST, status: "completed", minDispatches: 1 },
  {
    request: WORKFLOW_SAVE_REQUEST,
    status: "completed",
    minEffects: 1,
    continuation: { execution: "completed", minEffects: 1 },
  },
];

export const OBSIDIAN_OPERATIONS = ["write", "edit", "move", "rename", "delete"] as const;

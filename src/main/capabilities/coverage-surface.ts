import { resolveCTS } from "../agents/cts";
import { readCompatibilityCatalog, validateCompatibilityActions } from "../agents/preparation";
import type { CapabilityRegistry } from "./registry";
import { commanderWorkflowV1, commanderWorkflowV2 } from "../workflows/definitions/commander";
import { conversationalWorkflowV1, conversationalWorkflowV2 } from "../workflows/definitions/conversational";
import { obsidianWorkflow } from "../workflows/definitions/obsidian";

/**
 * The model-visible surface of every action, computed from the real workflow definitions (all versions) through
 * the same capability resolution the runner uses, plus the validated compatibility policy.
 */
export function computeWorkflowSurface(registry: CapabilityRegistry, actions: readonly string[]): Map<string, string[]> {
  const modules = registry
    .nodes()
    .filter((node) => !node.id.includes("."))
    .map((node) => node.id);
  const surface = new Map<string, string[]>();
  const add = (action: string, label: string): void => void surface.set(action, [...(surface.get(action) ?? []), label]);
  for (const definition of [
    conversationalWorkflowV1,
    conversationalWorkflowV2,
    commanderWorkflowV1,
    commanderWorkflowV2,
    obsidianWorkflow,
  ]) {
    for (const step of definition.steps) {
      if (step.type !== "agent" || step.agentId !== "commander") continue;
      const cts = resolveCTS({
        invocationId: `${definition.id}.${step.id}`,
        agentId: "commander",
        workflow: definition.context,
        step: step.context,
        capabilities: step.capabilities,
        sources: [],
        ceiling: { modules, actions: [] },
      });
      for (const action of actions) {
        const allowed =
          cts.policy.allowed.actions.includes(action) || cts.policy.allowed.modules.some((module) => action.startsWith(`${module}.`));
        if (allowed) add(action, `${definition.id}@${definition.version}.${step.id}`);
      }
    }
  }
  for (const action of validateCompatibilityActions(readCompatibilityCatalog(registry)).allowed) add(action, "compat");
  return surface;
}

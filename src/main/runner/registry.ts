import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";
import type { CapabilityRegistry, ActionContext } from "../capabilities/registry";
import type { VisualRunnerSession } from "./session";

export const VISIBLE_RUNNER_ACTIONS = ["environment.platform"] as const;
const catalogId = (id: string): boolean => id === "environment" || id === "environment.platform";
const emptyArguments = z.object({}).strict();
const invokeArguments = z.object({ name: z.literal("environment.platform"), args: emptyArguments.default({}) }).strict();
const refused = (action: string): ActionResult => ({
  action,
  status: "denied",
  code: "visible_runner_scope",
  summary: "This isolated scenario permits only its owned environment.platform read. No effect was dispatched.",
});

/** Deny-all filesystem/mutation/launch world. Discovery is also narrowed by the prepared owner policy. */
export function restrictVisualRunnerRegistry(
  base: CapabilityRegistry,
  session: Pick<VisualRunnerSession, "authorizeTool">,
): CapabilityRegistry {
  const allowed = (context: ActionContext): boolean => session.authorizeTool(context);
  const registry: CapabilityRegistry = {
    nodes: () => base.nodes().filter((node) => catalogId(node.id)),
    metadata: () => (base.metadata?.() ?? []).filter((node) => catalogId(node.id)),
    normalize: (name, args) => (name === "environment.platform" ? (base.normalize?.(name, args) ?? { name, args }) : { name, args }),
    resolve: (name) => (catalogId(name) ? base.resolve(name) : { ok: false, code: "unknown_action", candidates: [] }),
    list: (category) => {
      if (category && !catalogId(category)) return { category, children: [], more: false, status: "error", code: "unknown_category" };
      const result = base.list(category);
      return { ...result, children: result.children.filter((node) => catalogId(node.id)) };
    },
    search: (query) => {
      const result = base.search(query);
      return { ...result, matches: result.matches.filter((node) => catalogId(node.id)) };
    },
    describe: (ids) => base.describe(ids.filter(catalogId)),
    invoke: async (name, args, context) => {
      if (name !== "environment.platform" || !emptyArguments.safeParse(args).success || !allowed(context)) return refused(name);
      return base.invoke(name, args, context);
    },
    forwardModelTool: async (name, args, context) => {
      if (!allowed(context)) return refused(name);
      if (name === "actions.invoke") {
        const parsed = invokeArguments.safeParse(args);
        return parsed.success ? registry.invoke(parsed.data.name, parsed.data.args, context) : refused(name);
      }
      if (!["capabilities.list", "capabilities.search", "capabilities.describe"].includes(name)) return refused(name);
      return base.forwardModelTool?.(name, args, context);
    },
  };
  return registry;
}

import { type ActionResult, type ActorKind } from "../../shared/action-contract";
import type { CommandMetadata } from "../../shared/command-metadata";
import { type CommandNode, type CommandResolution } from "../../shared/commands";
import { PERMANENT_MODEL_TOOLS, type PermanentModelTool } from "../../shared/model-tools";
import type { WorkflowAttribution } from "../../shared/workflows";
import { withInvocation, type InvocationPolicy } from "../agents/policy";
import type { WebServiceBinding } from "../alo/contracts";
import type { ResolveWebBinding } from "../web/binding";
import { captureCommand } from "../runtime/model-exchange";
export { PERMANENT_MODEL_TOOLS as MODEL_TOOL_NAMES, type PermanentModelTool as ModelToolName };
export type ActionContext = {
  /** Assigned by the backend tool loop; never accepted as a command argument. */
  toolCallId?: string;
  actor: ActorKind;
  threadId: string;
  turnId?: string;
  signal?: AbortSignal;
  /** Trusted backend correlation; never accepted in command arguments. */
  parentReceiptId?: string;
  receiptId?: string;
  onProgress?: (message: string) => void;
  invocation?: InvocationPolicy;
  attribution?: WorkflowAttribution;
  /** A verified backend substitution shares the semantic command's durable attempt. */
  derivedDispatch?: true;
  webBinding?: WebServiceBinding;
  /** Trusted main-owned collaborator; invoked only for an admitted web action immediately before dispatch. */
  resolveWebBinding?: ResolveWebBinding;
};
export type CapabilityRegistry = {
  /** Owner-enforced module ceiling. Restricted registries default to their own filtered nodes. */
  modelModules?: readonly string[];
  /** Trusted Alo transport. Production dispatch fails closed when unavailable. */
  forwardModelTool?: (name: string, args: unknown, context: ActionContext) => Promise<ActionResult | undefined>;
  /** Same canonical replay identity, using the live owner connection when available. */
  normalizeAsync?: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ name: string; args: Record<string, unknown> }>;
  normalize?: (name: string, args: Record<string, unknown>) => { name: string; args: Record<string, unknown> };
  metadata?: () => CommandMetadata[];
  nodes: () => CommandNode[];
  /** Same owner-provided ceiling as nodes(), without blocking the app to launch a process. */
  nodesAsync?: (signal?: AbortSignal) => Promise<CommandNode[]>;
  resolve: (name: string) => CommandResolution;
  list: (category?: string) => ListResult;
  search: (query: string) => SearchResult;
  describe: (ids: string[]) => DescribeResult;
  invoke: (name: string, args: Record<string, unknown>, context: ActionContext) => Promise<ActionResult>;
};
export type SearchMatch = {
  id: string;
  description: string;
  kind: "read" | "mutation" | "command";
  effect?: "read" | "write" | "launch" | "process";
  approval?: "none" | "required";
  syntax?: string;
  example?: Record<string, unknown>;
  suggestedInvocation?: {
    name: "actions.invoke";
    args: { name: string; args: Record<string, unknown> };
  };
  mutuallyExclusive?: string[][];
  missing?: string[];
  invalid?: string[];
  constraints?: string[];
  availability?: "enabled" | "restricted";
  aliases?: string[];
  reasons?: string[];
};
export type SearchResult = {
  availability?: "available" | "restricted" | "unregistered" | "no_match";
  query: string;
  matches: SearchMatch[];
  more: boolean;
  status?: "error";
  code?: "invalid_query";
  summary?: string;
};
export type ListResult = {
  category: string;
  children: Child[];
  more: boolean;
  status?: "error";
  code?: "unknown_category" | "not_a_category";
  summary?: string;
};
export type DescribeResult = {
  entries: Array<{
    id: string;
    description?: string;
    kind?: "read" | "mutation" | "category";
    approval?: "none" | "required";
    args?: unknown;
    syntax?: string;
    example?: Record<string, unknown>;
    code?: "unknown" | "truncated";
  }>;
  truncated: boolean;
};
export function canonicalListArguments(args: unknown): { category?: string } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return {};
  const record = args as Record<string, unknown>;
  const category = trimmedText(record.category) ?? trimmedText(record.path);
  return category ? { category } : {};
}
function trimmedText(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}
/** Trusted transport dispatch only; all model tool implementations belong to Alo. */
export async function dispatchModelTool(
  registry: CapabilityRegistry,
  name: string,
  args: unknown,
  context: ActionContext,
): Promise<ActionResult> {
  return withInvocation(context.invocation, () =>
    captureCommand(name, args, async () => {
      let result = await registry.forwardModelTool?.(name, args, context);
      if (!result) {
        return {
          action: name,
          status: "error",
          code: "alo_unavailable",
          summary: "Alo tool dispatch is unavailable.",
        };
      }
      if (result.status === "denied" && context.invocation?.attribution?.workflowId === "compat") {
        result = {
          ...result,
          summary: `${result.summary} Mutations are disabled in compatibility mode. Use the default workflow path to execute changes.`,
        };
      }
      return result;
    }),
  );
}

type Child = {
  id: string;
  description: string;
  kind: "read" | "mutation" | "category";
  syntax?: string;
};

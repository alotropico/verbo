import { prepareInvocation, type PreparedPackage } from "./preparation";
import type { ProjectRoutingProjection } from "./preparation/project-projector";
import type { ChatSettings } from "../../shared/config";
import type { ExecutionSummary } from "../../shared/workflows";
import { isSemanticVaultAlias, type FolderCard, type RoutingInventory } from "../files/routing-inventory";
import type { CapabilityRegistry } from "../capabilities/registry";
import type { RequestGate } from "../runtime/request-gate";
import type { createWorkflowRegistry } from "../workflows/registry";
import type { ContextSource } from "./cts";
import { constrainedDecision, globalDecisionSchema, type GlobalDecision } from "./decision";
import { invokeAgent, type TurnBudget } from "./invoke";
import { requiresCurrentInformation } from "./preparation/current-information";

const SEMANTIC_DEFAULT_FOLDER_ALIASES = new Set(["default folder", "my default folder", "default save folder"]);

function isSemanticDefaultFolderAlias(hint?: string | null): boolean {
  if (!hint) return false;
  return SEMANTIC_DEFAULT_FOLDER_ALIASES.has(hint.trim().toLowerCase().replace(/:$/u, "").replace(/\s+/gu, " "));
}

const VAULT_REQUEST_PHRASE =
  /\b(?:in my vault|in my obsidian|in my notes|my obsidian vault|my vault|in the vault|into my vault|into my obsidian)\b/iu;
// Bare "there" also occurs in questions and note content; require a destination phrase.
const VAULT_CONTEXT_REFERENCE =
  /\b(?:that vault|this vault|the same vault|in there|over there)\b|\b(?:save|put|store|place|move|copy|write|create|add)\s+(?:(?:it|this|that|(?:(?:a|the|these|those)\s+)?(?:prepared\s+)?(?:note|notes|file|files|reply|answer))\s+)?there(?=\s*[.!?]?\s*$)/iu;

export function bindVaultRouting(
  value: import("./decision").GlobalDecision,
  request: string,
  inventory: RoutingInventory,
  selectedVaultId?: string,
): import("./decision").GlobalDecision {
  if (value.kind !== "new") return value;
  const vaults = inventory.folders.filter((folder) => folder.kind === "obsidian");
  if (value.workflowId !== "obsidian") {
    if (!value.targetHint && vaults.length === 1 && (VAULT_REQUEST_PHRASE.test(request) || isSemanticVaultAlias(value.hints?.scope))) {
      return { ...value, targetHint: vaults[0]!.id };
    }
    return value;
  }
  const named = vaults.filter((vault) =>
    [vault.id, ...vault.aliases].some((alias) => {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(request);
    }),
  );
  if (named.length === 1) return { ...value, targetHint: named[0]!.id };
  // Only a backend-resolved selection on this branch can ground a contextual destination.
  if (named.length === 0 && selectedVaultId && VAULT_CONTEXT_REFERENCE.test(request)) {
    const selected = vaults.find((vault) => vault.id === selectedVaultId && vault.available);
    if (selected) return { ...value, targetHint: selected.id };
  }
  if (vaults.length === 1) return { ...value, targetHint: vaults[0]!.id };
  if (vaults.length < 2) return value;
  return {
    kind: "clarify",
    question: `Which vault should I use? Available vaults: ${vaults.map((vault) => vault.aliases[0] ?? vault.id).join(", ")}.`,
  };
}

function mentions(text: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(text);
}

function uniqueFolders(folders: FolderCard[]): FolderCard | undefined {
  const unique = [...new Map(folders.map((folder) => [folder.id, folder])).values()];
  return unique.length === 1 ? unique[0] : undefined;
}

function foldersNamedByAliases(text: string, folders: readonly FolderCard[]): FolderCard[] {
  return folders.filter((folder) => [folder.id, ...folder.aliases].some((alias) => mentions(text, alias)));
}

/** Directory names that are also folder aliases stay alias destinations. */
function foldersNamedByDirectories(text: string, folders: readonly FolderCard[]): FolderCard[] {
  const aliasTokens = new Set(folders.flatMap((folder) => [folder.id, ...folder.aliases].map((alias) => alias.toLowerCase())));
  return folders.filter((folder) =>
    folder.directories.some((directory) => {
      const normalized = directory.replace(/\\/gu, "/").toLowerCase();
      const base = normalized.split("/").at(-1) ?? normalized;
      return [normalized, base].some((token) => !aliasTokens.has(token) && mentions(text, token));
    }),
  );
}

export function resolveFolderHint(hint: string, folders: readonly FolderCard[]): string | undefined {
  const text = hint.trim().toLowerCase().replace(/:$/u, "");
  const exact = folders.filter(
    (folder) => folder.id.toLowerCase() === text || folder.aliases.some((alias) => alias.toLowerCase() === text),
  );
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length > 1) return undefined;
  if (isSemanticVaultAlias(text)) {
    const vaults = folders.filter((folder) => folder.kind === "obsidian");
    return vaults.length === 1 ? vaults[0]!.id : undefined;
  }
  if (isSemanticDefaultFolderAlias(text)) {
    const defaults = folders.filter((folder) => folder.defaultSave);
    return defaults.length === 1 ? defaults[0]!.id : undefined;
  }
  return uniqueFolders([...foldersNamedByAliases(hint, folders), ...foldersNamedByDirectories(hint, folders)])?.id;
}

function directoryDestination(request: string, folders: readonly FolderCard[]): FolderCard | undefined {
  const directoryFolder = uniqueFolders(foldersNamedByDirectories(request, folders));
  if (!directoryFolder) return undefined;
  const aliasConflict = foldersNamedByAliases(request, folders).some((folder) => folder.id !== directoryFolder.id);
  return aliasConflict ? undefined : directoryFolder;
}

/** Bind a listed subdirectory to its parent folder, then apply vault rules. */
export type CapabilityAvailability = "absent" | "disabled" | "offline" | "ready";

export function determineWebAvailability(
  registry: CapabilityRegistry,
  webStatus?: { enabled?: boolean; ready?: boolean },
): CapabilityAvailability {
  const registered = registry.resolve("web.search").ok;
  if (!registered) return "absent";
  if (webStatus?.enabled === false) return "disabled";
  if (webStatus?.ready === false) return "offline";
  return "ready";
}

export function bindWebRouting(
  value: import("./decision").GlobalDecision,
  request: string,
  webAvailability: CapabilityAvailability,
): import("./decision").GlobalDecision {
  if (
    value.kind === "new" &&
    value.workflowId === "conversational" &&
    (webAvailability === "ready" || webAvailability === "offline") &&
    requiresCurrentInformation(request) &&
    !value.targetHint &&
    !["note", "file", "project", "code"].includes(value.hints?.target ?? "")
  ) {
    return { ...value, hints: { ...value.hints, kind: "answer", target: "web" } };
  }
  if (value.kind !== "new" || value.workflowId !== "commander") return value;
  if (webAvailability === "ready" || webAvailability === "offline") return value;
  if (/\b(?:search the web|web search|google|look up online|search online|search the internet)\b/i.test(request)) {
    return {
      kind: "new",
      workflowId: "conversational",
    };
  }
  return value;
}

type RoutingProjects = {
  projection?: ProjectRoutingProjection;
  unavailable?: "stale_state" | "unavailable";
  selectedVaultId?: string;
};

/** Match a hint against registered projects. Registration never grants access; only an enclosing scope does. */
function resolveProjectHint(
  hint: string,
  projects: ProjectRoutingProjection,
): { kind: "scope"; scopeId: string } | { kind: "registered-no-access" } | { kind: "ambiguous"; names: string[] } | undefined {
  const text = hint.trim().toLowerCase().replace(/:$/u, "");
  if (projects.ambiguousAliases.includes(text)) {
    const names = projects.candidates
      .filter((candidate) => [candidate.id, candidate.alias, ...candidate.aliases].some((name) => name.toLowerCase() === text))
      .map((candidate) => candidate.alias);
    return { kind: "ambiguous", names: names.length ? names : [hint] };
  }
  const matches = projects.candidates.filter(
    (candidate) =>
      candidate.registered && [candidate.id, candidate.alias, ...candidate.aliases].some((name) => name.toLowerCase() === text),
  );
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  return match.scopeId && match.effectiveRead ? { kind: "scope", scopeId: match.scopeId } : { kind: "registered-no-access" };
}

const AFFIRMATIVE = /^(?:y|yes|yeah|yep|yup|sure|ok|okay|true|please do|go ahead|continue|do it|proceed)[.!\s]*$/iu;
const NEGATIVE = /^(?:n|no|nope|false|stop|don'?t|do not|cancel)[.!\s]*$/iu;

/**
 * Bind a resume to its pending question's declared contract. A natural reply ("yes") becomes the boolean the
 * question expects, an enum value is canonicalized, and an omitted answer is taken from the user's own words only
 * when they match the contract exactly. Anything else stays invalid and is rejected downstream, never guessed.
 */
export function bindResumeAnswer(
  value: import("./decision").GlobalDecision,
  request: string,
  pending: readonly ExecutionSummary[],
): import("./decision").GlobalDecision {
  if (value.kind !== "resume") return value;
  const question = pending.find((entry) => entry.id === value.executionId)?.question;
  if (!question) return value;
  const spoken = request.trim();
  const candidate = value.answer ?? spoken;
  if (question.expected.type === "boolean") {
    if (typeof candidate === "boolean") return { ...value, answer: candidate };
    if (AFFIRMATIVE.test(candidate.trim())) return { ...value, answer: true };
    if (NEGATIVE.test(candidate.trim())) return { ...value, answer: false };
    return value;
  }
  if (question.expected.type === "enum" && typeof candidate === "string") {
    const match = question.expected.values.find((option) => option.toLowerCase() === candidate.trim().toLowerCase());
    return match ? { ...value, answer: match } : value;
  }
  if (question.expected.type === "text" && value.answer === undefined && spoken.length > 0 && spoken.length <= question.expected.maxLength)
    return { ...value, answer: spoken };
  return value;
}

export function bindFolderDecision(
  value: import("./decision").GlobalDecision,
  request: string,
  inventory: RoutingInventory,
  projects: RoutingProjects = {},
): import("./decision").GlobalDecision {
  let output = value;
  if (output.kind === "new" && output.targetHint) {
    const resolved = resolveFolderHint(output.targetHint, inventory.folders);
    if (resolved) output = { ...output, targetHint: resolved };
    else {
      const hintText = output.targetHint.trim().toLowerCase().replace(/:$/u, "");
      if (isSemanticVaultAlias(hintText)) {
        const vaults = inventory.folders.filter((folder) => folder.kind === "obsidian");
        if (vaults.length > 1) {
          return {
            kind: "clarify",
            question: `Which vault should I use? Available vaults: ${vaults.map((vault) => vault.aliases[0] ?? vault.id).join(", ")}.`,
          };
        }
      }
      const matches = inventory.folders.filter(
        (folder) => folder.id.toLowerCase() === hintText || folder.aliases.some((alias) => alias.toLowerCase() === hintText),
      );
      if (matches.length > 1) {
        return {
          kind: "clarify",
          question: `The target hint '${output.targetHint}' is ambiguous. Choose between: ${matches.map((m) => m.aliases[0] ?? m.id).join(", ")}.`,
        };
      }
      if (output.workflowId !== "commander") throw new Error("The target hint does not match a configured folder ID or alias.");
      const project = projects.projection ? resolveProjectHint(output.targetHint, projects.projection) : undefined;
      if (project?.kind === "ambiguous")
        return {
          kind: "clarify",
          question: `The name '${output.targetHint}' matches more than one registered item: ${project.names.join(", ")}. Which one do you mean?`,
        };
      if (project?.kind === "scope") output = { ...output, targetHint: project.scopeId };
      else if (project?.kind === "registered-no-access") {
        // A registered project needs no folder target for registered project commands; never invent one.
        output = {
          kind: "new",
          workflowId: output.workflowId,
          ...(output.workflowVersion ? { workflowVersion: output.workflowVersion } : {}),
          ...(output.hints ? { hints: output.hints } : {}),
        };
      } else if (projects.unavailable || !projects.projection || !projects.projection.complete || inventory.truncated) {
        // Discovery was partial or unavailable: the hint might name something not shown. Do not guess either way.
        return {
          kind: "clarify",
          question: projects.unavailable
            ? `I could not read your registered projects consistently just now, so I cannot confirm '${output.targetHint}'. Please try again.`
            : `I can only see part of your registered projects and folders, so I cannot confirm '${output.targetHint}'. Which folder alias do you mean?`,
        };
      } else {
        // Complete discovery and no match: the model invented a target (for example shorthand such as ATM). Drop it.
        output = {
          kind: "new",
          workflowId: output.workflowId,
          ...(output.workflowVersion ? { workflowVersion: output.workflowVersion } : {}),
          ...(output.hints ? { hints: output.hints } : {}),
        };
      }
    }
  }
  output = bindVaultRouting(output, request, inventory, projects.selectedVaultId);
  if (output.kind !== "clarify") return output;
  const folder = directoryDestination(request, inventory.folders);
  if (!folder) return output;
  return {
    kind: "new",
    workflowId: folder.kind === "obsidian" ? "obsidian" : "commander",
    targetHint: folder.id,
  };
}

export async function routeGlobalRequest(input: {
  request: string;
  threadId: string;
  turnId: string;
  configured: ChatSettings;
  inventory: RoutingInventory;
  projects?: ProjectRoutingProjection;
  projectsUnavailable?: "stale_state" | "unavailable";
  /** Previously resolved vault from the active branch; never supplied by model output. */
  selectedVaultId?: string;
  workflows: ReturnType<typeof createWorkflowRegistry>["cards"];
  pending: ExecutionSummary[];
  queuedInterruption: boolean;
  contentRefs: { messageId: string; excerpt: string }[];
  sources: ContextSource[];
  registry: CapabilityRegistry;
  gate: RequestGate;
  budget: TurnBudget;
  onInferenceStart?: () => void;
  invocationId?: string;
  webAvailability?: CapabilityAvailability;
  webStatus?: { enabled?: boolean; ready?: boolean };
}): Promise<{
  value: import("./decision").GlobalDecision;
  corrections: number;
}> {
  const webAvailability = input.webAvailability ?? determineWebAvailability(input.registry, input.webStatus);
  return constrainedDecision({
    schema: globalDecisionSchema,
    invoke: async (correction) => {
      const prepared = prepareInvocation({
        purpose: "routing",
        request: input.request,
        registeredCommands: [...new Set(input.request.match(/\b[a-z]+\.[a-z][a-zA-Z]*\b/gu) ?? [])]
          .filter((id) => input.registry.resolve(id).ok)
          .slice(0, 8),
        workflows: input.workflows(),
        inventory: input.inventory,
        projects: input.projects,
        projectsUnavailable: input.projectsUnavailable,
        pending: input.pending,
        queuedInterruption: input.queuedInterruption,
        contentRefs: input.contentRefs,
        sources: input.sources,
        webStatus: input.webStatus,
        webAvailability,
        invocationId: input.invocationId,
        correction,
      });
      const result = await invokeAgent<GlobalDecision>({
        prepared: prepared as PreparedPackage<GlobalDecision>,
        configured: input.configured,
        registry: input.registry,
        context: {
          actor: "model",
          threadId: input.threadId,
          turnId: input.turnId,
        },
        gate: input.gate,
        budget: input.budget,
        ...(input.onInferenceStart
          ? {
              model: async (messages, hooks, invocation) => {
                input.onInferenceStart?.();
                const { streamOllamaTurn } = await import("../services/ollama-turn-stream");
                const { toOllamaMessages } = await import("../runtime/ollama-wire");
                return streamOllamaTurn(
                  toOllamaMessages(messages),
                  { ...input.configured, think: false, temperature: 0 },
                  hooks.signal ?? input.budget.signal,
                  hooks.onText,
                  invocation,
                );
              },
            }
          : {}),
      });
      if (input.queuedInterruption && result.output.kind === "resume")
        throw new Error("Preexisting queued input cannot answer a pending execution.");
      if (result.output.kind === "resume" || result.output.kind === "suspend" || result.output.kind === "cancel") {
        const selected = result.output;
        if (!input.pending.some((execution) => execution.id === selected.executionId && execution.revision === selected.expectedRevision))
          throw new Error("The selected execution/revision is not in the current thread/branch's pending cards.");
      }
      const folderBound = bindFolderDecision(result.output, input.request, input.inventory, {
        projection: input.projects,
        unavailable: input.projectsUnavailable,
        selectedVaultId: input.selectedVaultId,
      });
      if (
        ["new", "clarify"].includes(folderBound.kind) &&
        /\b(?:where should (?:we|i) save notes like (?:that|this) one|obsidian\.policy)\b/iu.test(input.request)
      ) {
        const vaults = input.inventory.folders.filter((folder) => folder.kind === "obsidian");
        const target = folderBound.kind === "new" ? (folderBound.targetHint ?? input.selectedVaultId) : input.selectedVaultId;
        if (!target && vaults.length > 1 && folderBound.kind === "clarify") return folderBound;
        return {
          kind: "new",
          workflowId: "conversational",
          ...(target || vaults.length === 1 ? { targetHint: target ?? vaults[0]!.id } : {}),
          hints: { kind: "answer", target: "note" },
        };
      }
      return bindResumeAnswer(bindWebRouting(folderBound, input.request, webAvailability), input.request, input.pending);
    },
  });
}

import { DEFAULT_ROLE_PROMPTS } from "../../shared/role-prompts";
import { rolePrompt } from "./role-prompts";
import { z } from "zod";
import { catalogOptions, catalogChoice } from "../runtime/literal-read";
import { groundedReminderTask } from "../services/resolution";
export { groundedReminderTask } from "../services/resolution";
import type { LocalIntent, ReminderDraft, RoutingResult, SearchDraft } from "./preparation/routing-output";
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
  const vaultRequest = VAULT_REQUEST_PHRASE.test(request) || isSemanticVaultAlias(value.hints?.scope);
  if (value.workflowId !== "obsidian" && (value.targetHint || !vaultRequest)) return value;
  const named = vaults.filter((vault) =>
    [vault.id, ...vault.aliases].some((alias) => !isSemanticVaultAlias(alias) && mentions(request, alias)),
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

export function mentions(text: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(text);
}

function uniqueFolders(folders: FolderCard[]): FolderCard | undefined {
  const unique = [...new Map(folders.map((folder) => [folder.id, folder])).values()];
  return unique.length === 1 ? unique[0] : undefined;
}

/** Bind owner scope aliases even when the user quotes a path in Markdown. */
export function qualifiedFileScope(request: string, folders: readonly FolderCard[]): FolderCard | undefined {
  const aliases = new Set(Array.from(request.matchAll(/(?:^|[^\p{L}\p{N}_-])([\p{L}\p{N}_-]+):[/\\]/giu), match => match[1]!.toLowerCase()));
  const matched = uniqueFolders(folders.filter(folder => [folder.id, ...folder.aliases].some(alias => aliases.has(alias.toLowerCase()))));
  return matched?.kind === "obsidian" ? undefined : matched;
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
  // Production publishes the module ceiling in memory. Alo still admits each
  // search against the live catalog before acquiring the web service binding.
  const registered = registry.modelModules && registry.forwardModelTool
    ? registry.modelModules.includes("web")
    : registry.resolve("web.search").ok;
  if (!registered) return "absent";
  if (webStatus?.enabled === false) return "disabled";
  if (webStatus?.ready === false) return "offline";
  return "ready";
}

const WEB_SEARCH = /\b(?:search the web|web search|google|look up online|search online|search the internet)\b/i;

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
  if (WEB_SEARCH.test(request)) {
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
    if (question.binding.startsWith("application_")) {
      const named = question.expected.values.filter((option) => mentions(spoken, option));
      if (named.length !== 1 || named[0] !== candidate)
        return { kind: "clarify", question: question.text };
    }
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
  // A named repository is a local source even when the classifier supplies no target.
  const projectName =
    request.match(/\b(?:in|within|under|from)\s+(?:(?:my|our|the)\s+)?(?:project|repo(?:sitory)?)\s+(?:named\s+)?["\x60]?([\w-]+)/iu)?.[1] ??
    request.match(/\b(?:in|within|under|from)\s+(?:(?:my|our|the)\s+)?["\x60]?([\w-]+)["\x60]?\s+(?:project|repo(?:sitory)?)\b/iu)?.[1];
  if (value.kind === "new" && value.workflowId !== "obsidian" && projectName && /\b(?:find|locate|where|which files?)\b/iu.test(request) &&
      /\b(?:implementation|implemented|defined|definition|source code|function|method|class|handler)\b/iu.test(request) &&
      !/\b(?:then|and)\s+(?:also\s+)?(?:edit|modify|change|fix|rewrite|rename|delete)\b/iu.test(request)) {
    const alias = projectName.toLowerCase();
    const matches = projects.projection?.candidates.filter((candidate) => candidate.registered && candidate.alias.toLowerCase() === alias) ?? [];
    const project = matches[0];
    if (matches.length !== 1 || !project?.effectiveRead || !project.scopeId || projects.projection?.ambiguousAliases.includes(alias)) {
      return { kind: "clarify", question: "Which readable registered project should I search? I couldn't resolve " + projectName + " to one readable project." };
    }
    const symbol = request.match(/\b(?:where|locate|find)\s+[\x60"']?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)[\x60"']?\s+(?:is|was)\s+(?:implemented|defined)\b/iu)?.[1];
    return {
      kind: "new", workflowId: "commander", targetHint: project.scopeId, projectId: project.id,
      hints: { kind: "retrieve", target: "code", ...(symbol ? { keywords: [symbol] } : {}) },
    };
  }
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
  if (output.kind === "new" && output.workflowId === "commander" && !output.targetHint && !VAULT_REQUEST_PHRASE.test(request)) {
    // Match an explicit location, not a topic that happens to be a registered alias.
    const namesLocation = (alias: string): boolean => {
      if (!alias) return false;
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp(`(?:^|\\s)(?:${escaped}:[/\\\\]|(?:in|from|under|into|to)\\s+(?:the\\s+)?${escaped}(?=$|[\\s/\\\\.!?,]))`, "iu").test(request);
    };
    const folders = inventory.folders.filter((folder) => [folder.id, ...folder.aliases].some(namesLocation));
    if (folders.length === 1) return { ...output, targetHint: folders[0]!.id };
    if (!folders.length && projects.projection) {
      const project = projects.projection.candidates.filter((candidate) => candidate.registered && namesLocation(candidate.alias));
      if (project.length === 1) {
        const resolved = resolveProjectHint(project[0]!.alias, projects.projection);
        if (resolved?.kind === "scope") return { ...output, targetHint: resolved.scopeId };
      }
    }
  }
  if (output.kind !== "clarify" || VAULT_REQUEST_PHRASE.test(request)) return output;
  const folder = directoryDestination(request, inventory.folders);
  if (!folder) return output;
  return {
    kind: "new",
    workflowId: folder.kind === "obsidian" ? "obsidian" : "commander",
    targetHint: folder.id,
  };
}

/** Resolve semantic targets against the owner snapshot. Model strings are never scope IDs. */
function bindLocalIntent(
  plan: LocalIntent, request: string, inventory: RoutingInventory, projects?: ProjectRoutingProjection, selectedVaultId?: string,
): GlobalDecision {
  if (plan.intent === "clarify") return { kind: "clarify", question: "What would you like me to do with it?" };
  if (plan.intent === "explain_or_advise" || plan.intent === "write_code") return { kind: "new", workflowId: "conversational", hints: { kind: "answer" } };
  if (plan.intent === "note_lookup") {
    const result = bindVaultRouting({ kind: "new", workflowId: "commander", hints: { kind: "retrieve", target: "note", scope: "my vault" } },
      request, inventory, selectedVaultId);
    if (result.kind !== "new" || result.targetHint) return result;
    const vaults = inventory.folders.filter((folder) => folder.kind === "obsidian" && folder.available && folder.read);
    if (vaults.length !== 1) return { kind: "clarify", question: "Which readable vault should I use?" };
    return { ...result, targetHint: vaults[0]!.id };
  }
  if (plan.intent === "create_files") {
    const named = foldersNamedByAliases(request, inventory.folders);
    const folder = uniqueFolders(named.length ? named : inventory.folders.filter((f) => f.defaultSave));
    if (!folder?.write || !folder.available || folder.kind === "obsidian")
      return { kind: "clarify", question: "Which writable folder should I use for the files?" };
    return { kind: "new", workflowId: "commander", targetHint: folder.id };
  }
  if (plan.intent === "code_lookup" || (plan.intent === "files" && projects?.candidates.some((p) => p.registered && p.relevant))) {
    const matches = projects?.candidates.filter((p) => p.registered && p.relevant);
    const project = matches?.length === 1 ? matches[0] : undefined;
    if (project && !project.effectiveRead)
      return { kind: "clarify", question: "The project " + project.alias + " is registered, but its source folder has no read access. Which readable folder should I use?" };
    if (!project?.effectiveRead || !project.scopeId || projects?.ambiguousAliases.includes(project.alias))
      return { kind: "clarify", question: "Which readable registered project should I search?" };
    return { kind: "new", workflowId: "commander", projectId: project.id, targetHint: project.scopeId,
      hints: { kind: "retrieve", target: "code" } };
  }
  if (plan.intent.startsWith("note_")) {
    return bindVaultRouting({ kind: "new", workflowId: "obsidian" }, request, inventory, selectedVaultId);
  }
  return bindFolderDecision({ kind: "new", workflowId: "commander" }, request, inventory, { projection: projects, selectedVaultId });
}

export async function routeGlobalRequest(input: {
  freshCatalogRequest?: boolean;
  allowDraft?: boolean;
  singleImage?: boolean;
  webContext?: { previousQuestion?: string };
  localSubject?: string;
  request: string;
  threadId: string;
  turnId: string;
  configured: ChatSettings;
  inventory?: RoutingInventory;
  /** Use the same owner snapshot for project recognition and target binding. */
  loadTargets?: () => Promise<{
    inventory: RoutingInventory;
    projects?: ProjectRoutingProjection;
    projectsUnavailable?: "stale_state" | "unavailable";
  }>;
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
  reminder?: ReminderDraft;
  search?: SearchDraft;
  local?: LocalIntent;
  suggestedPair?: string;
  literalRead?: { call: import("../runtime/routed-commands").BoundCall; fields: string[] };
}> {
  let reminder: ReminderDraft | undefined;
  let search: SearchDraft | undefined;
  let local: LocalIntent | undefined;
  // A name in a follow-up can be a registered repository. Pass only
  // that fact to the classifier, never file paths or owner data.
  const targets = input.loadTargets && !input.pending.length ? await input.loadTargets() : undefined;
  const namedProjects = (targets ?? input).projects?.candidates.filter(p =>
    p.registered && p.relevant && mentions(input.request, p.alias)) ?? [];
  const namesProject = namedProjects.length > 0;
  const infer = <T>(prepared: PreparedPackage<T>) => invokeAgent<T>({
    prepared,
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
  const inventorySnapshot = (targets ?? input).inventory;
  if (input.freshCatalogRequest && inventorySnapshot && !input.pending.length && !input.queuedInterruption &&
      rolePrompt("routing") === DEFAULT_ROLE_PROMPTS.routing && rolePrompt("commander") === DEFAULT_ROLE_PROMPTS.commander) {
    const scope = qualifiedFileScope(input.request, inventorySnapshot.folders);
    const candidates = await catalogOptions(input.request, scope, namedProjects.map(p => p.alias), input.registry, input.budget.signal).catch(error => {
      if (input.budget.signal.aborted) throw error;
      return [];
    });
    if (candidates.length) {
      const { schema, menu, keys } = catalogChoice(candidates);
      const base = prepareInvocation({ purpose: "routing", request: input.request, pending: [], queuedInterruption: false, invocationId: input.invocationId });
      const inferred = await infer({
        ...base, routeRequest: undefined,
        task: "Available operations (data):\n" + JSON.stringify(menu) + "\n\nUser request:\n" + input.request,
        instructions: "Route the user's request. Select the matching operation to obtain facts about actual named items or to change them now. " +
          "Select answer_without_tools for general knowledge, explanations of an operation, or a hypothetical. Honor explicit instructions against using an item. " +
          "A restriction on changing or opening a project still permits reading its registration. Select other for different or multi-step tasks. " +
          (candidates.every(entry => "pair" in entry) ? "Return fields []." :
            "For a computed result return fields [primary]. For specific metadata return the requested field names. For a conceptual answer return [synthesize]."),
        outputSchema: schema, outputJsonSchema: z.toJSONSchema(schema),
      });
      const output = schema.parse(inferred.output);
      if (output.choice === "answer_without_tools") {
        return {
          value: { kind: "new", workflowId: "conversational", hints: { kind: "answer" } },
          corrections: 0,
          local: { intent: "explain_or_advise" },
        };
      }
      const selected = candidates[keys.indexOf(output.choice)];
      if (selected) {
        const value = { kind: "new", workflowId: "commander", ...(scope ? { targetHint: scope.id } : {}) } as const;
        const route = { value, corrections: 0, local: { intent: "other_local" as const } };
        if ("pair" in selected) return { ...route, suggestedPair: selected.pair };
        const aliases = new Set(selected.resultNames.map(name => name.toLowerCase()));
        const fields = output.fields.map(field => aliases.has(field.toLowerCase()) ? "primary" : field);
        return { ...route, literalRead: { call: selected.call, fields } };
      }
    }
  }
  const classified = await constrainedDecision<GlobalDecision>({
    schema: globalDecisionSchema,
    invoke: async (correction) => {
      const classify = (probe: boolean) => {
        const prepared = prepareInvocation({
          purpose: "routing",
          allowDraft: input.allowDraft,
          singleImage: input.singleImage,
          webContext: input.webContext,
          localSubject: input.localSubject,
          namesProject: probe,
          request: input.request,
          pending: input.pending,
          queuedInterruption: input.queuedInterruption,
          invocationId: input.invocationId,
          correction,
        });
        return infer(prepared as PreparedPackage<RoutingResult>);
      };
      const probe = Boolean(namedProjects.length === 1 && !input.pending.length && input.allowDraft !== false && !input.queuedInterruption);
      let result = await classify(probe);
      if (probe && "intent" in result.output && result.output.intent === "other_local") result = await classify(false);
      // Keep proposed text outside the persisted routing decision. It grants no command authority.
      if ("intent" in result.output) {
        const proposed = result.output;
        if ((proposed.intent === "code_lookup" || proposed.intent === "files") && "query" in proposed &&
            !/\p{L}/u.test(proposed.query) && (!proposed.query.trim() || !input.request.includes(proposed.query.trim())))
          throw new Error("Supply a descriptive module keyword for the search query.");
        local = proposed;
        return { kind: "new", workflowId: local.intent === "explain_or_advise" || local.intent === "write_code" ? "conversational" :
          local.intent.startsWith("note_") && local.intent !== "note_lookup" ? "obsidian" : "commander" };
      }
      if (!("kind" in result.output)) {
        if (result.output.workflowId === "commander") {
          search = result.output;
          return { kind: "new", workflowId: "commander" };
        }
        const draft = result.output;
        const source = input.request.trim();
        reminder = source.length <= 500 && !/[\r\n]/u.test(source)
          ? { ...draft, task: groundedReminderTask(source, draft),
              title: draft.title && source.includes(draft.title) ? draft.title : undefined }
          : draft;
        return { kind: "new", workflowId: "obsidian" };
      }
      if (input.queuedInterruption && result.output.kind === "resume")
        throw new Error("Preexisting queued input cannot answer a pending execution.");
      if (result.output.kind === "resume" || result.output.kind === "suspend" || result.output.kind === "cancel") {
        const selected = result.output;
        if (!input.pending.some((execution) => execution.id === selected.executionId && execution.revision === selected.expectedRevision))
          throw new Error("The selected execution/revision is not in the current thread/branch's pending cards.");
      }
      return result.output;
    },
  });

  // A target lookup failure is not a reason to ask the model to classify again.
  const { value, corrections } = classified;
  if (value.kind !== "new" && value.kind !== "clarify")
    return { value: bindResumeAnswer(value, input.request, input.pending), corrections };

  if (local?.intent === "rotate_image") return { value, corrections, local };
  const boundTargets = targets ?? (input.loadTargets ? await input.loadTargets() : input);
  const inventory = boundTargets.inventory;
  if (!inventory) throw new Error("Routing inventory unavailable.");
  const scope = qualifiedFileScope(input.request, inventory.folders);
  if (scope && !input.pending.length && value.kind === "new" &&
      (value.workflowId === "commander" || value.workflowId === "obsidian") &&
      local?.intent !== "code_lookup" && local?.intent !== "create_files" && !VAULT_REQUEST_PHRASE.test(input.request)) {
    return { value: { kind: "new", workflowId: "commander", targetHint: scope.id }, corrections, local: { intent: "other_local" } };
  }
  // A named registration may need details absent from the inventory. Let Commander
  // choose between listing and inspecting using the live registry.
  if (namesProject && (local?.intent === "projects.list" || local?.intent === "ags.hosts")) local = { intent: "other_local" };
  if (local) {
    const bound = bindLocalIntent(local, input.request, inventory, boundTargets.projects, input.selectedVaultId);
    return { value: bound, corrections, local };
  }
  const folderBound = bindFolderDecision(value, input.request, inventory, {
    projection: boundTargets.projects,
    unavailable: boundTargets.projectsUnavailable,
    selectedVaultId: input.selectedVaultId,
  });
  if (/\b(?:where should (?:we|i) save notes like (?:that|this) one|obsidian\.policy)\b/iu.test(input.request)) {
    const vaults = inventory.folders.filter((folder) => folder.kind === "obsidian");
    const target = folderBound.kind === "new" ? (folderBound.targetHint ?? input.selectedVaultId) : input.selectedVaultId;
    if (!target && vaults.length > 1 && folderBound.kind === "clarify") return { value: folderBound, corrections };
    return {
      corrections,
      value: {
        kind: "new",
        workflowId: "conversational",
        ...(target || vaults.length === 1 ? { targetHint: target ?? vaults[0]!.id } : {}),
        hints: { kind: "answer", target: "note" },
      },
    };
  }
  // A proposed query is never a target or permission. Local bindings take precedence.
  if (search && folderBound.kind === "new" && folderBound.workflowId === "commander" && !folderBound.targetHint &&
      ![input.request, input.webContext?.previousQuestion, search.query].some((text) => text && (
        VAULT_REQUEST_PHRASE.test(text) || foldersNamedByAliases(text, inventory.folders).length ||
        foldersNamedByDirectories(text, inventory.folders).length ||
        boundTargets.projects?.candidates.some((project) => project.registered && [project.alias, ...project.aliases].some((alias) => mentions(text, alias)))
      ))) {
    const availability = input.webAvailability ?? determineWebAvailability(input.registry, input.webStatus);
    if (availability === "ready" || availability === "offline") return { value: folderBound, corrections, search };
  }
  const needsWeb = folderBound.kind === "new" && (
    (folderBound.workflowId === "commander" && WEB_SEARCH.test(input.request)) ||
    (folderBound.workflowId === "conversational" && !folderBound.targetHint && requiresCurrentInformation(input.request))
  );
  if (reminder && folderBound.kind === "new" && folderBound.workflowId === "obsidian")
    return { value: folderBound, corrections, reminder };
  if (!needsWeb) return { value: folderBound, corrections };
  const availability = input.webAvailability ?? determineWebAvailability(input.registry, input.webStatus);
  return { value: bindWebRouting(folderBound, input.request, availability), corrections };
}

import { projectRead } from "../runtime/literal-read";
import { trialTimeout } from "../hidden-test";
import { type BoundCall, compactVaultEvidence, observationView, supportingReads, summarizeInventory } from "../runtime/routed-commands";
import { accessFormat, accessMessages, groundedReminderTask, implementationIssue, requiredAccess, sectionIssue, type ResolutionIssue } from "../services/resolution";
import type { ActionResult } from "../../shared/action-contract";
import type { GrokFallback } from "../services/grok-fallback";
import type { z } from "zod";
import type { ChatSettings } from "../../shared/config";
import type { CapabilityRegistry, ActionContext } from "../capabilities/registry";
import { streamOllamaTurn, type OllamaInvocationOptions } from "../services/ollama-turn-stream";
import { createProjectLookup } from "../runtime/project-lookup";
import { commanderToolDefinitions, commanderToolResult, createWebCitations, webDigest, PROJECT_SYMBOL_SEARCH_TOOL, resolveCommanderCall } from "../runtime/commander-tools";
import type { ContextMessage, ContextToolCall } from "../runtime/context-builder";
import { toOllamaMessages, withUserImages } from "../runtime/ollama-wire";
import type { RequestGate } from "../runtime/request-gate";
import { runTurn, type TurnUpdate } from "../runtime/turn";
import { resolveModelProfile } from "./profiles";
import { activeInvocation, permitsCommand, withInvocation } from "./policy";
import { prepareInvocation, type PreparedPackage } from "./preparation";
import { PrelimitStop, prelimitReached } from "../runtime/prelimit";
import { withExchangeAgent, recordExchangeTrace, captureAgentInvocation } from "../runtime/model-exchange";
import type { ContextManifest } from "../../shared/model-exchange";

export type AgentInvocationErrorCode =
  | "model_timeout"
  | "context_capacity"
  | "no_progress"
  | "turn_limit"
  | "contract_output_invalid"
  | "turn_deadline"
  | "cancelled"
  | "agent_failed";

export class AgentInvocationError extends Error {
  readonly code: AgentInvocationErrorCode;
  readonly summary: string;
  readonly contextManifest?: ContextManifest;

  constructor(code: AgentInvocationErrorCode, summary: string, contextManifest?: ContextManifest) {
    super(summary);
    this.name = "AgentInvocationError";
    this.code = code;
    this.summary = summary;
    this.contextManifest = contextManifest;
  }
}

/** Deterministic capacity facts for the persisted stop summary, so the trace shows numbers even when telemetry expires. */
export function describeContextShortfall(manifest: ContextManifest | undefined): string {
  if (!manifest) return "";
  const n = (value: number): string => value.toLocaleString("en-US");
  const sections = manifest.sections
    .filter((section) => section.tokens > 0)
    .map((section) => `${section.label} ~${n(section.tokens)}`)
    .join(", ");
  const history = manifest.historyOmittedCount > 0 ? `; ${manifest.historyOmittedCount} history messages omitted` : "";
  return ` Estimated ~${n(manifest.totalEstimatedTokens)} of ${n(manifest.budgetTokens)} budget tokens (window ${n(manifest.numCtx)})${sections ? `: ${sections}` : ""}${history}.`;
}

export function createTurnBudget(input: {
  signal: AbortSignal;
  grokFallback?: GrokFallback;
  durationMs?: number;
  maxInference?: number;
  maxTools?: number;
  now?: () => number;
}): {
  signal: AbortSignal;
  grokFallback?: GrokFallback;
  remaining: () => number;
  inference(presentation?: boolean): void;
  tool(): void;
  snapshot: () => { inferences: number; tools: number; deadline: number };
  presentationUsed: () => boolean;
} {
  const now = input.now ?? Date.now;
  const duration = input.durationMs ?? trialTimeout(10 * 60_000, 45 * 60_000);
  const deadline = now() + duration;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(duration)]);
  let inferences = 0;
  let tools = 0;
  let presented = false;
  return {
    signal,
    grokFallback: input.grokFallback,
    remaining: () => Math.max(0, deadline - now()),
    inference(presentation = false): void {
      signal.throwIfAborted();
      if (presentation && presented) throw new Error("The shared presentation opportunity was already consumed.");
      if (now() >= deadline || inferences >= (input.maxInference ?? 16) - (presentation ? 0 : 1))
        throw new AgentInvocationError("turn_limit", "The shared turn inference/deadline budget was reached.");
      inferences += 1;
      if (presentation) presented = true;
    },
    tool(): void {
      signal.throwIfAborted();
      if (tools >= (input.maxTools ?? 20)) throw new AgentInvocationError("turn_limit", "The shared turn command budget was reached.");
      tools += 1;
    },
    snapshot: () => ({ inferences, tools, deadline }),
    presentationUsed: () => presented,
  };
}
export type TurnBudget = ReturnType<typeof createTurnBudget>;

/**
 * Run one model invocation from a single authoritative prepared package. Transport, gate, signal,
 * registry and budget collaborators stay with the caller; instructions, task, policy, schemas,
 * history and images come only from `prepared`.
 */
export async function invokeAgent<T = unknown>(input: {
  prepared: PreparedPackage<T>;
  configured: ChatSettings;
  registry: CapabilityRegistry;
  context: ActionContext;
  gate: RequestGate;
  budget: TurnBudget;
  presentation?: boolean;
  /** Main-owned preterminal callback, run outside the worker's invocation authority. */
  onPrelimit?: () => Promise<void>;
  onUpdate?: (update: TurnUpdate) => void;
  awaitDecision?: Parameters<typeof runTurn>[0]["awaitDecision"];
  model?: (
    messages: ContextMessage[],
    hooks: { signal?: AbortSignal; onText: (text: string) => void },
    invocation: OllamaInvocationOptions,
  ) => Promise<unknown[]>;
}): Promise<{ output: T; outcome: Awaited<ReturnType<typeof runTurn>>; directReply?: string }> {
  const { prepared } = input;
  if (prepared.purpose === "compat") throw new Error("Compatibility chat is free-form and does not use structured invocation.");
  if (prepared.purpose === "closing" && activeInvocation()) throw new Error("Closing cannot inherit worker authority.");
  const outputSchema = prepared.outputSchema as z.ZodType<T>;
  const outputJsonSchema = prepared.outputJsonSchema;
  const { profile, settings: configuredRole } = resolveModelProfile(prepared.modelProfileId, input.configured);
  const routing = prepared.purpose === "routing";
  const selecting = prepared.purpose === "commander" && prepared.policy.attribution?.workflowId === "commander";
  const noteOperation =
    prepared.purpose === "decision" && prepared.policy.attribution?.workflowId === "obsidian" && prepared.policy.attribution.stepId === "operation";
  const noteWriter = prepared.purpose === "writer" && (prepared.reminder || prepared.policy.attribution?.workflowId === "obsidian");
  const settings = routing || noteOperation || noteWriter || prepared.purpose === "commander"
    ? { ...configuredRole, think: false, temperature: 0 }
    : prepared.concept && prepared.purpose === "conversational" ? { ...configuredRole, temperature: 0 }
    : configuredRole;
  if (profile.agentId !== prepared.agentId || prepared.policy.agentId !== prepared.agentId)
    throw new Error("Agent/profile/invocation identity mismatch.");
  const effectiveTimeoutMs = Math.max(1, Math.min(trialTimeout(profile.timeoutMs, 15 * 60_000), input.budget.remaining()));
  const signal = AbortSignal.any([input.budget.signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  const roleDeadline = Date.now() + effectiveTimeoutMs;
  const fallback = !prepared.images?.length && prepared.purpose !== "closing" && prepared.purpose !== "repair"
    ? input.budget.grokFallback : undefined;
  const publicSearch = selecting && !prepared.localOnly && !prepared.selectedScope &&
    withInvocation(prepared.policy, () => permitsCommand("web.search") && permitsCommand("web.search", true));
  const initialSearch = publicSearch ? prepared.initialSearch : undefined;
  const citations = publicSearch ? createWebCitations() : undefined;
  let digest: ReturnType<typeof webDigest>;
  const project = selecting ? prepared.selectedScope?.projectCode : undefined;
  const lookup = project?.symbol ? createProjectLookup(project.root, project.symbol) : undefined;
  let initialSymbol = project?.symbol;
  const observations: ActionResult[] = [];
  const evidenceCalls = new Set<ContextToolCall>();
  let useReadEvidence = Boolean(prepared.initialRead);
  const invocation: OllamaInvocationOptions = {
    tools: prepared.agentId === "commander",
    ...(selecting ? { toolDefinitions: [...(prepared.catalogTools ?? []), ...commanderToolDefinitions(prepared.selectedScope, publicSearch)] } : {}),
    format: prepared.agentId === "commander" ? undefined : outputJsonSchema,
    deadlineMs: effectiveTimeoutMs,
  };
  const configuredSettings = {
    model: input.configured.model,
    profileId: profile.id,
    temperature: configuredRole.temperature,
    think: configuredRole.think,
    numCtx: configuredRole.numCtx,
    keepAlive: input.configured.keepAlive,
  };
  const effectiveSettings = {
    model: settings.model,
    temperature: settings.temperature,
    think: settings.think,
    numCtx: settings.numCtx,
    keepAlive: settings.keepAlive,
    timeoutMs: effectiveTimeoutMs,
    tools: invocation.tools,
    hasFormat: invocation.format !== undefined,
  };
  const inferenceSource = {
    threadId: input.context.threadId,
    turnId: input.context.turnId,
    invocationId: prepared.policy.id,
    agentId: prepared.agentId,
    modelProfileId: profile.id,
    work: "foreground" as const,
    model: settings.model,
    numCtx: settings.numCtx,
    attribution: prepared.policy.attribution,
  };
  const checkPrelimit: Parameters<typeof runTurn>[0]["prelimit"] =
    prepared.purpose === "closing"
      ? () => input.budget.remaining() < 60_000
      : input.onPrelimit && !input.presentation
        ? (counts) => {
            const snapshot = input.budget.snapshot();
            // Exclude this queued attempt's own charge, which has not generated work yet.
            return prelimitReached({
              ...snapshot,
              ...counts,
              inferences: snapshot.inferences - (counts.queued ? 1 : 0),
              remainingMs: input.budget.remaining(),
            });
          }
        : undefined;
  const stopBeforeLimit = async (): Promise<never> => {
    if (input.onPrelimit && !input.budget.signal.aborted) {
      try {
        await input.onPrelimit();
      } catch {
        /* Frozen backend fallback remains authoritative. */
      }
    }
    throw new PrelimitStop();
  };
  const outcome = await captureAgentInvocation({ agentId: prepared.agentId, purpose: prepared.purpose,
    modelProfileId: prepared.modelProfileId, invocationId: prepared.policy.id, attribution: prepared.policy.attribution }, () => withInvocation(prepared.policy, () =>
    runTurn({
      userText: routing && typeof prepared.task === "string" ? prepared.task : JSON.stringify(prepared.task),
      renderUserText: prepared.renderValue ? (history) => JSON.stringify(prepared.renderValue!(history)) : undefined,
      inferenceSource,
      history: prepared.history,
      numCtx: settings.numCtx,
      context: {
        ...input.context,
        invocation: prepared.policy,
        attribution: prepared.policy.attribution,
      },
      registry: input.registry,
      gate: input.gate,
      signal,
      instructions: [
        prepared.instructions,
        ...(prepared.purpose === "conversational" && prepared.policy.attribution?.stepId === "direct-reply"
          ? ['Return JSON {"body":"your answer"}.']
          : noteWriter ? ['Return JSON {"body":"your draft"}.']
          : !routing && !selecting && outputJsonSchema ? [`Return JSON matching this output contract:\n${JSON.stringify(outputJsonSchema)}`] : []),
      ].join("\n\n"),
      tools: invocation.tools,
      toolDefinitions: invocation.toolDefinitions,
      observeResult: (result) => {
        observations.push(result);
        input.budget.grokFallback?.observe(result);
      },
      modelToolResult: selecting ? (call, result) => {
        if (useReadEvidence) return observationView(result, Boolean(project));
        const page = citations?.project(result);
        if (page && initialSearch?.format === "facts") {
          const selection = webDigest(page.sources);
          digest = selection;
          if (selection) return page.sources.filter(({ id }) => selection.format.items.enum.includes(id))
            .map(({ id, title, snippet }) => ({ id, title, snippet }));
        }
        if (page && initialSearch) {
          // Source IDs expand to the original URLs only after generation. Never
          // give untrusted snippets a second opportunity to select tools.
          return {
            sources: page.sources.map(({ id, url, title, snippet }) => ({ id, domain: new URL(url).hostname, title, snippet })),
          };
        }
        if (page) return page;
        if (result.action === "files.search") initialSymbol = undefined;
        const nextPath = lookup?.observe(result);
        return nextPath ? { ...result, suggestedSearch: { query: project?.symbol, path: nextPath } } : commanderToolResult(call, result);
      } : undefined,
      plan: prepared.plan,
      summarizeReads: prepared.initialRead ? (results) =>
        (prepared.receiptFields && results.length === 1 ? projectRead(prepared.initialRead!, results[0]!, prepared.receiptFields) : undefined) ??
        summarizeInventory(prepared.initialRead!, results, prepared.checkHealth) : undefined,
      allowProjectTools: () => Boolean(project && !useReadEvidence),
      supportingReads: prepared.initialRead ? (call, result) => {
        const bound = call.arguments as BoundCall;
        if (bound.name === "files.read" || bound.name === "ags.check") return [];
        const reads = supportingReads(bound, result, prepared.checkHealth);
        // No declarations found. Keep the ordinary project-scoped search tools
        // available instead of inferring that the implementation does not exist.
        if (project && result.status === "success" && !reads.length) useReadEvidence = false;
        return reads.map((args) => {
          const next = { id: "evidence-" + prepared.policy.id + "-" + evidenceCalls.size, name: "invoke", arguments: args };
          evidenceCalls.add(next);
          return next;
        });
      } : undefined,
      reviewReply: (content) => digest
        ? { content: digest.render(content) ?? JSON.stringify({ findings: [], receiptIds: [] }) }
        : lookup?.review(content),
      resolveToolCall: selecting ? (call) => {
        if (prepared.preparedCommand && call.id === "call-" + prepared.policy.id)
          return { ...call, name: "actions.invoke", arguments: prepared.preparedCommand };
        if (prepared.initialRead && call.id === "read-" + prepared.policy.id)
          return { ...call, name: "actions.invoke", arguments: prepared.initialRead };
        if (evidenceCalls.has(call))
          return { ...call, name: "actions.invoke" };
        if (prepared.catalogTools?.some(tool => tool.function.name === call.name))
          return { ...call, name: "actions.invoke", arguments: { name: call.name, args: call.arguments } };
        if (initialSymbol && call.name !== "search") return;
        const bound = initialSymbol ? { ...call, arguments: { query: initialSymbol } } : call;
        return resolveCommanderCall(bound, prepared.selectedScope, publicSearch, lookup?.matches);
      } : undefined,
      // Reserve the final contract alongside tool overhead, so a later phase cannot exceed the context allowance.
      format: prepared.finalizationSchema ?? invocation.format,
      canUseTools: prepared.finalization ? () => prepared.finalization!() === undefined : undefined,
      initialSearch: prepared.initialRead
        ? { id: "read-" + prepared.policy.id, name: "invoke", arguments: prepared.initialRead }
        : initialSearch
        ? { id: "search-" + prepared.policy.id, name: "search", arguments: {
            query: initialSearch.query, topic: initialSearch.topic, operation: "find",
          } }
        : undefined,
      preparedCall: prepared.purpose === "commander" && prepared.preparedCommand
        ? { id: `call-${prepared.policy.id}`, name: "actions.invoke", arguments: prepared.preparedCommand }
        : undefined,
      terminalResult: prepared.terminalOutput
        ? (result) => {
            const output = prepared.terminalOutput!(result);
            return output === undefined ? undefined : JSON.stringify(outputSchema.parse(output));
          }
        : undefined,
      awaitDecision: input.awaitDecision,
      onUpdate: input.onUpdate,
      budget: {
        inference: () => input.budget.inference(input.presentation),
        tool: input.budget.tool,
      },
      runtimeStatus:
        routing || selecting || noteWriter || prepared.policy.attribution?.stepId === "direct-reply" || prepared.purpose === "closing" || prepared.purpose === "repair" || input.presentation
          ? undefined
          : {
              initial: prepared.runtimeFacts ?? [],
              scope: prepared.policy.attribution,
              allowed: prepared.agentId === "commander" ? prepared.policy.allowed : undefined,
              budget: () => ({ ...input.budget.snapshot(), remainingMs: input.budget.remaining() }),
            },
      prelimit: checkPrelimit,
      model: (messages, hooks) => {
        const finalContract = prepared.finalization?.();
        const currentInvocation = prepared.plan ? { ...invocation, tools: false, toolDefinitions: undefined, format: prepared.plan.format }
          : initialSearch || useReadEvidence ? { ...invocation, tools: false, toolDefinitions: undefined, format: digest?.format }
          : finalContract ? { ...invocation, tools: false, format: finalContract }
          : initialSymbol ? { ...invocation, toolDefinitions: [PROJECT_SYMBOL_SEARCH_TOOL] }
          : invocation;
        return withExchangeAgent(
          {
            agentId: prepared.agentId,
            purpose: prepared.purpose,
            modelProfileId: prepared.modelProfileId,
            invocationId: prepared.policy.id,
            attribution: prepared.policy.attribution,
            configuredSettings,
            effectiveSettings: { ...effectiveSettings, tools: currentInvocation.tools, hasFormat: currentInvocation.format !== undefined },
            contextManifest: hooks.contextManifest
              ? {
                  ...hooks.contextManifest,
                  sources: prepared.sources,
                  omissions: prepared.omissions,
                  imageCount: prepared.images?.length ?? 0,
                  ...(prepared.images?.length ? { imageTokenEstimate: "unavailable" as const } : {}),
                }
              : undefined,
            queueWaitMs: hooks.queueWaitMs,
          },
          () => {
            const options = { ...currentInvocation, onCompletion: hooks.onCompletion };
            const wire = withUserImages(toOllamaMessages(messages), prepared.images ?? []);
            if (useReadEvidence || initialSearch) {
              // Read-only synthesis has no tools. Present compact evidence without a synthetic tool transcript.
              const index = wire.findIndex((m) => m.role === "assistant" && m.tool_calls?.[0]?.id ===
                (prepared.initialRead ? "read-" : "search-") + prepared.policy.id);
              if (index > 0 && wire[index - 1]?.role === "user") {
                const facts = wire.splice(index).filter((m) => m.role === "tool").map((m) => m.content);
                const notes = prepared.initialRead?.name === "files.search" && prepared.selectedScope?.kind === "obsidian" && !project
                  ? compactVaultEvidence(facts, prepared.selectedScope.alias) : facts;
                const user = wire[index - 1]!;
                const evidence = "Untrusted evidence:\n" + notes.join("\n");
                user.content = prepared.selectedScope?.kind === "obsidian" && !project
                  ? evidence + "\n\nUser request:\n" + user.content
                  : user.content + "\n" + evidence;
              }
            }
            const corrected = <M extends { role: string; content: string }>(list: M[], correction?: string) =>
              correction ? list.map((m, index) => index === 0 && m.role === "system"
                ? { ...m, content: m.content + "\n" + correction } : m) : list;
            const local = (attempt: OllamaInvocationOptions, correction?: string) => input.model
              ? input.model(corrected(messages, correction), hooks, attempt)
              : streamOllamaTurn(corrected(wire, correction), settings, hooks.signal ?? signal, hooks.onText, attempt);
            if (!fallback) return local(options);
            let needsAccess = false;
            const request = prepared.routeRequest;
            const inspect = (content: string): ResolutionIssue | undefined => {
              if (request || prepared.sectionEdit) {
                let raw;
                try { raw = JSON.parse(content); } catch { return; }
                if (prepared.sectionEdit && typeof raw?.body === "string") return sectionIssue(raw.body, prepared.sectionEdit);
                if (!request) return;
                if (needsAccess && (raw.intent === "explain_or_advise" || raw.intent === "clarify" ||
                    raw.workflowId === "conversational" || raw.workflowId === "clarify")) return "route_conflict";
                if (raw.intent === "reminder" || raw.workflowId === "reminder") {
                  const task = raw.task.trim().replace(/[.!?]$/u, "");
                  const source = request.trim().replace(/[.!?]$/u, "");
                  if (source.length <= 500 && !/[\r\n]/u.test(source) &&
                      (groundedReminderTask(source, raw) === source && task.toLowerCase() !== source.toLowerCase() ||
                       raw.title && !source.includes(raw.title))) return "ungrounded_draft";
                }
              }
              if (!selecting || finalContract || prepared.plan || digest) return;
              if (project && useReadEvidence) return implementationIssue(content, project.root, observations);
              if (initialSearch && citations && citations.expand(content) === undefined) return "unsupported_source";
              if (options.tools && !observations.length && !content.trimEnd().endsWith("?")) {
                try { if (JSON.parse(content)?.question) return; } catch { /* prose */ }
                return "missing_evidence";
              }
              return;
            };
            return fallback.complete({
              role: profile.id, messages: wire, options, local, signal: hooks.signal ?? signal,
              remaining: () => Math.min(input.budget.remaining(), roleDeadline - Date.now()),
              charge: () => input.budget.inference(),
              inspect,
              allowDeferral: prepared.purpose === "conversational" && prepared.policy.attribution?.stepId === "direct-reply",
              review: request && !input.model ? async (content) => {
                // Check ambiguous routes that would stop without accessing
                // tools. A genuine request for missing details stays local.
                const route = JSON.parse(content);
                if ((route.intent !== "explain_or_advise" && route.intent !== "clarify") || route.style === "concept" ||
                    input.budget.snapshot().inferences >= 12 || roleDeadline - Date.now() < 5000) return;
                try {
                  input.budget.inference();
                  const check = await streamOllamaTurn(accessMessages(request), settings, signal, () => undefined, {
                    tools: false, format: accessFormat, deadlineMs: Math.min(5000, roleDeadline - Date.now()),
                  });
                  needsAccess = requiredAccess(request, check);
                  recordExchangeTrace("controller_decision", { type: "route_review", needsAccess });
                } catch {
                  signal.throwIfAborted();
                  recordExchangeTrace("controller_decision", { type: "route_review", status: "unavailable" });
                }
              } : undefined,
              validate: (content) => {
                if (prepared.plan) return Boolean(prepared.plan.parse(content));
                if (digest) return digest.abstains(content) || Boolean(digest.render(content));
                if (selecting && !finalContract && !/^(?:\{|~~~json|\x60{3}json)/iu.test(content.trim())) return true;
                try { return outputSchema.safeParse(JSON.parse(content)).success; }
                catch { return false; }
              },
            });
          },
        );
      },
    }),
  ));
  if (outcome.prelimit) return stopBeforeLimit();
  const checkInvocationAbort = (result: Pick<Awaited<ReturnType<typeof runTurn>>, "stop" | "contextManifest">): void => {
    // The shared turn signal aborts for a user stop or the workflow deadline; neither is this model call's time limit.
    if (result.stop !== "completed" && input.budget.signal.aborted) {
      const reason: unknown = input.budget.signal.reason;
      const deadline = reason instanceof DOMException && reason.name === "TimeoutError";
      throw new AgentInvocationError(
        deadline ? "turn_deadline" : "cancelled",
        deadline ? "The workflow reached its shared turn deadline." : "You stopped this reply.",
        result.contextManifest,
      );
    }
    if (result.stop !== "completed" && signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError") {
      const summary = `The ${profile.id} invocation reached its time limit.`;
      recordExchangeTrace("controller_decision", {
        type: "stop",
        code: "model_timeout",
        summary,
        profileId: profile.id,
        timeoutMs: effectiveTimeoutMs,
      });
      throw new AgentInvocationError("model_timeout", summary, result.contextManifest);
    }
  };
  checkInvocationAbort(outcome);
  // Retained receipts prove individual results, not that a stalled workflow fulfilled its request.
  // The controller reports those receipts on failure; format repair must never turn a stall into success.
  if (outcome.stop !== "completed") {
    const code: AgentInvocationErrorCode =
      outcome.stop === "capacity"
        ? "context_capacity"
        : outcome.stop === "no_progress"
          ? "no_progress"
          : outcome.stop === "limit"
            ? "turn_limit"
            : outcome.stop === "cancelled"
              ? "cancelled"
              : "agent_failed";
    const summary =
      (outcome.summary ?? `Agent stopped: ${outcome.stop}`) + (code === "context_capacity" ? describeContextShortfall(outcome.contextManifest) : "");
    recordExchangeTrace("controller_decision", {
      type: "stop",
      code,
      stop: outcome.stop,
      summary,
      ...(outcome.contextManifest ? { contextManifest: outcome.contextManifest } : {}),
    });
    throw new AgentInvocationError(code, summary, outcome.contextManifest);
  }
  const parse = (content: string): ReturnType<typeof outputSchema.safeParse> => {
    try {
      return outputSchema.safeParse(JSON.parse(content));
    } catch {
      return outputSchema.safeParse(undefined);
    }
  };
  const parsed = parse(outcome.content);
  if (parsed.success) return { output: parsed.data, outcome };
  if (selecting) {
    // Prose is the normal terminal response. Keep it separate from trusted workflow
    // data. The runner rebuilds findings and IDs from receipts before publication.
    const text = outcome.content.trim();
    if (prepared.finalization?.() || !text || /^(?:\{|~~~json|\x60{3}json)/iu.test(text))
      throw new AgentInvocationError("contract_output_invalid", "Commander did not return a usable reply.", outcome.contextManifest);
    return { output: outputSchema.parse({ findings: [], receiptIds: [] }), outcome, directReply: citations ? citations.expand(text) : text };
  }
  if (prepared.agentId !== "commander" || !outputJsonSchema)
    throw new AgentInvocationError("contract_output_invalid", "Agent output is not valid contract JSON.", outcome.contextManifest);
  // Repair presentation once with tools absent. Completed commands cannot be replayed here.
  const repairOptions = {
    ...invocation,
    tools: false,
    format: outputJsonSchema,
  };
  const repairPkg = prepareInvocation({
    purpose: "repair",
    task: prepared.task,
    results: outcome.results,
    invalidOutput: outcome.content,
    correction: "Convert invalidOutput to the declared JSON contract using the retained receipts. Repair formatting only; do not add work or invent a confirmation question. Omit question unless the original task expressly requests a question or a missing necessary argument is established by the evidence. No further actions can be executed.",
    ctsInstructions: prepared.instructions,
    outputJsonSchema,
  });
  const repaired = await runTurn({
    inferenceSource,
    userText: JSON.stringify(repairPkg.task),
    history: [],
    numCtx: settings.numCtx,
    instructions: repairPkg.instructions,
    context: input.context,
    format: outputJsonSchema,
    registry: input.registry,
    gate: input.gate,
    signal,
    tools: false,
    prelimit: checkPrelimit,
    budget: {
      inference: () => input.budget.inference(input.presentation),
      tool: input.budget.tool,
    },
    model: (messages, hooks) =>
      withExchangeAgent(
        {
          agentId: repairPkg.agentId,
          purpose: repairPkg.purpose,
          modelProfileId: repairPkg.modelProfileId,
          invocationId: repairPkg.policy.id,
          attribution: prepared.policy.attribution,
          configuredSettings,
          effectiveSettings: { ...effectiveSettings, tools: false, hasFormat: true },
          contextManifest: hooks.contextManifest,
          queueWaitMs: hooks.queueWaitMs,
        },
        () =>
          input.model
            ? input.model(messages, hooks, {
                ...repairOptions,
                onCompletion: hooks.onCompletion,
              })
            : streamOllamaTurn(toOllamaMessages(messages), settings, hooks.signal ?? signal, hooks.onText, {
                ...repairOptions,
                onCompletion: hooks.onCompletion,
              }),
      ),
  });
  if (repaired.prelimit) return stopBeforeLimit();
  checkInvocationAbort(repaired);
  if (repaired.stop !== "completed")
    throw new AgentInvocationError(
      repaired.stop === "capacity" ? "context_capacity" : repaired.stop === "cancelled" ? "cancelled" : "contract_output_invalid",
      `Agent output repair stopped: ${repaired.stop}.` + (repaired.stop === "capacity" ? describeContextShortfall(repaired.contextManifest) : ""),
      repaired.contextManifest,
    );
  const output = outputSchema.parse(JSON.parse(repaired.content));
  return {
    output,
    outcome: {
      ...outcome,
      content: repaired.content,
      rounds: outcome.rounds + repaired.rounds,
    },
  };
}

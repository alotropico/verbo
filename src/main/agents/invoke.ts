import type { z } from "zod";
import type { ChatSettings } from "../../shared/config";
import type { CapabilityRegistry, ActionContext } from "../capabilities/registry";
import { streamOllamaTurn, type OllamaInvocationOptions } from "../services/ollama-turn-stream";
import type { ContextMessage } from "../runtime/context-builder";
import { toOllamaMessages, withUserImages } from "../runtime/ollama-wire";
import type { RequestGate } from "../runtime/request-gate";
import { runTurn, type TurnUpdate } from "../runtime/turn";
import { resolveModelProfile } from "./profiles";
import { activeInvocation, withInvocation } from "./policy";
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
  durationMs?: number;
  maxInference?: number;
  maxTools?: number;
  now?: () => number;
}): {
  signal: AbortSignal;
  remaining: () => number;
  inference(presentation?: boolean): void;
  tool(): void;
  snapshot: () => { inferences: number; tools: number; deadline: number };
  presentationUsed: () => boolean;
} {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.durationMs ?? 10 * 60_000);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.durationMs ?? 10 * 60_000)]);
  let inferences = 0;
  let tools = 0;
  let presented = false;
  return {
    signal,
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
}): Promise<{ output: T; outcome: Awaited<ReturnType<typeof runTurn>> }> {
  const { prepared } = input;
  if (prepared.purpose === "compat") throw new Error("Compatibility chat is free-form and does not use structured invocation.");
  if (prepared.purpose === "closing" && activeInvocation()) throw new Error("Closing cannot inherit worker authority.");
  const outputSchema = prepared.outputSchema as z.ZodType<T>;
  const outputJsonSchema = prepared.outputJsonSchema;
  const { profile, settings } = resolveModelProfile(prepared.modelProfileId, input.configured);
  if (profile.agentId !== prepared.agentId || prepared.policy.agentId !== prepared.agentId)
    throw new Error("Agent/profile/invocation identity mismatch.");
  const effectiveTimeoutMs = Math.max(1, Math.min(profile.timeoutMs, input.budget.remaining()));
  const signal = AbortSignal.any([input.budget.signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  const invocation: OllamaInvocationOptions = {
    tools: prepared.agentId === "commander",
    format: prepared.agentId === "commander" ? undefined : outputJsonSchema,
    deadlineMs: effectiveTimeoutMs,
  };
  const configuredSettings = {
    model: input.configured.model,
    profileId: profile.id,
    temperature: settings.temperature,
    think: settings.think,
    numCtx: settings.numCtx,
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
      userText: JSON.stringify(prepared.task),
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
        ...(outputJsonSchema ? [`Return JSON matching this output contract:\n${JSON.stringify(outputJsonSchema)}`] : []),
      ].join("\n\n"),
      tools: invocation.tools,
      // Reserve the final contract alongside tool overhead, so a later phase cannot exceed the context allowance.
      format: prepared.finalizationSchema ?? invocation.format,
      canUseTools: prepared.finalization ? () => prepared.finalization!() === undefined : undefined,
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
        prepared.purpose === "closing" || prepared.purpose === "repair" || input.presentation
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
        const currentInvocation = finalContract ? { ...invocation, tools: false, format: finalContract } : invocation;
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
          () =>
            input.model
              ? input.model(messages, hooks, {
                  ...currentInvocation,
                  onCompletion: hooks.onCompletion,
                })
              : streamOllamaTurn(
                  withUserImages(toOllamaMessages(messages), prepared.images ?? []),
                  settings,
                  hooks.signal ?? signal,
                  hooks.onText,
                  { ...currentInvocation, onCompletion: hooks.onCompletion },
                ),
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

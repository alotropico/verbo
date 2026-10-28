import type { z } from "zod";
import type { ChatSettings } from "../../shared/config";
import type { CapabilityRegistry, ActionContext } from "../capabilities/registry";
import { streamOllamaTurn, type OllamaInvocationOptions } from "../services/ollama-turn-stream";
import type { ContextMessage } from "../runtime/context-builder";
import { toOllamaMessages, withUserImages } from "../runtime/ollama-wire";
import type { RequestGate } from "../runtime/request-gate";
import { runTurn, type TurnUpdate } from "../runtime/turn";
import { resolveModelProfile } from "./profiles";
import { withInvocation } from "./policy";
import { prepareInvocation, type PreparedPackage } from "./preparation";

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
} {
  const now = input.now ?? Date.now;
  const deadline = now() + (input.durationMs ?? 10 * 60_000);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.durationMs ?? 10 * 60_000)]);
  let inferences = 0;
  let tools = 0;
  return {
    signal,
    remaining: () => Math.max(0, deadline - now()),
    inference(presentation = false): void {
      signal.throwIfAborted();
      if (now() >= deadline || inferences >= (input.maxInference ?? 16) - (presentation ? 0 : 1))
        throw new Error("The shared turn inference/deadline budget was reached.");
      inferences += 1;
    },
    tool(): void {
      signal.throwIfAborted();
      if (tools >= (input.maxTools ?? 20)) throw new Error("The shared turn command budget was reached.");
      tools += 1;
    },
    snapshot: () => ({ inferences, tools, deadline }),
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
  const outputSchema = prepared.outputSchema as z.ZodType<T>;
  const outputJsonSchema = prepared.outputJsonSchema;
  const { profile, settings } = resolveModelProfile(prepared.modelProfileId, input.configured);
  if (profile.agentId !== prepared.agentId || prepared.policy.agentId !== prepared.agentId)
    throw new Error("Agent/profile/invocation identity mismatch.");
  const signal = AbortSignal.any([
    input.budget.signal,
    AbortSignal.timeout(Math.max(1, Math.min(profile.timeoutMs, input.budget.remaining()))),
  ]);
  const invocation: OllamaInvocationOptions = {
    tools: prepared.agentId === "commander",
    format: prepared.agentId === "commander" ? undefined : outputJsonSchema,
    deadlineMs: Math.max(1, Math.min(profile.timeoutMs, input.budget.remaining())),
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
  const outcome = await withInvocation(prepared.policy, () =>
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
      format: invocation.format,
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
      model: (messages, hooks) =>
        input.model
          ? input.model(messages, hooks, {
              ...invocation,
              onCompletion: hooks.onCompletion,
            })
          : streamOllamaTurn(
              withUserImages(toOllamaMessages(messages), prepared.images ?? []),
              settings,
              hooks.signal ?? signal,
              hooks.onText,
              { ...invocation, onCompletion: hooks.onCompletion },
            ),
    }),
  );
  if (outcome.stop !== "completed" && signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError")
    throw new Error(`The ${profile.id} invocation reached its time limit.`);
  // Retained receipts prove individual results, not that a stalled workflow fulfilled its request.
  // The controller reports those receipts on failure; format repair must never turn a stall into success.
  if (outcome.stop !== "completed") throw new Error(outcome.summary ?? `Agent stopped: ${outcome.stop}`);
  const parse = (content: string): ReturnType<typeof outputSchema.safeParse> => {
    try {
      return outputSchema.safeParse(JSON.parse(content));
    } catch {
      return outputSchema.safeParse(undefined);
    }
  };
  const parsed = parse(outcome.content);
  if (parsed.success) return { output: parsed.data, outcome };
  if (prepared.agentId !== "commander" || !outputJsonSchema) throw new Error("Agent output is not valid contract JSON.");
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
    correction: "Return the declared JSON contract. Questions belong in question, not a command. No further actions can be executed.",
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
    budget: {
      inference: () => input.budget.inference(input.presentation),
      tool: input.budget.tool,
    },
    model: (messages, hooks) =>
      input.model
        ? input.model(messages, hooks, {
            ...repairOptions,
            onCompletion: hooks.onCompletion,
          })
        : streamOllamaTurn(toOllamaMessages(messages), settings, hooks.signal ?? signal, hooks.onText, {
            ...repairOptions,
            onCompletion: hooks.onCompletion,
          }),
  });
  if (repaired.stop !== "completed") throw new Error(`Agent output repair stopped: ${repaired.stop}`);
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

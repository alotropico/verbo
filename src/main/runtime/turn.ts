import { actionResultSchema, DEFAULT_TURN_LIMITS, type ActionResult } from "../../shared/action-contract";
import { createProductionRegistry } from "../capabilities/catalog";
import { canonicalListArguments, dispatchModelTool, type ActionContext, type CapabilityRegistry } from "../capabilities/registry";
import { aggregateOllamaToolStream, type AggregatedOllamaStream, type AggregatedToolCall } from "../services/ollama-tool-stream";
import type { MemorySnapshot } from "../../shared/memory";
import type { ContextManifest, ContextSectionEstimate, GuardEvidence } from "../../shared/model-exchange";
import {
  buildTurnContext,
  wireOverheadTokens,
  contextTokens,
  fitToolMessages,
  type ContextMessage,
  type ContextToolCall,
  type ContextToolMessage,
  type WireOptions,
} from "./context-builder";
import { USER_ABORT_NOTICE } from "../../shared/chat-ipc";
import { backendNoticeSchema, type BackendNotice } from "../../shared/backend-notice";
import { turnStopNotice } from "./turn-report";
import { CHAT_REQUEST_PRIORITY, type RequestGate } from "./request-gate";
import { stableCommandJson } from "../capabilities/preparation";
import type { InferenceSource } from "../../shared/inference-metrics";
import { inferenceMeasurements } from "./prompt-eval";
import { renderRuntimeStatus, type RuntimeStatus } from "../agents/preparation/runtime-facts";
import { PRELIMIT_SUMMARY } from "./prelimit";

export type TurnStop = "completed" | "paused" | "cancelled" | "limit" | "capacity" | "no_progress" | "failed";

export type TurnOutcome = {
  stop: TurnStop;
  content: string;
  rounds: number;
  toolRequests: number;
  results: ActionResult[];
  summary?: string;
  removedCount: number;
  contextManifest?: ContextManifest;
  prelimit?: true;
};

export type TurnUpdate =
  | { type: "notice"; notice: BackendNotice }
  | { type: "trimmed"; removedCount: number }
  | { type: "text"; text: string }
  | {
      type: "assistant_tools";
      content: string;
      toolCalls: ContextToolCall[];
    }
  | {
      type: "tool_result";
      toolName: string;
      content: string;
      result: ActionResult;
      call: ContextToolCall;
      startedAt?: number;
      finishedAt?: number;
      durationMs?: number;
      guard?: GuardEvidence;
    }
  | {
      type: "approval";
      toolName: string;
      result: ActionResult;
      call: ContextToolCall;
    }
  | { type: "stop"; stop: TurnStop; content: string; summary?: string };

type ModelHooks = {
  onText: (snapshot: string) => void;
  signal?: AbortSignal;
  onCompletion?: (chunk: unknown) => void;
  contextManifest?: ContextManifest;
  queueWaitMs?: number;
};

type Model = (messages: ContextMessage[], hooks: ModelHooks) => Promise<unknown[]>;

async function toolKey(registry: CapabilityRegistry, name: string, args: unknown, signal?: AbortSignal): Promise<string> {
  if (name === "actions.invoke" && isRecord(args) && typeof args.name === "string") {
    const parameters = isRecord(args.args) ? args.args : {};
    const normalized = registry.normalizeAsync
      ? await registry.normalizeAsync(args.name, parameters, signal)
      : registry.normalize?.(args.name, parameters) ?? { name: args.name, args: args.args ?? {} };
    return `${name}:${stableCommandJson(normalized)}`;
  }
  if (name === "capabilities.list") return `${name}:${stableCommandJson(canonicalListArguments(args))}`;
  return `${name}:${stableCommandJson(args)}`;
}

function stalledSummary(results: readonly ActionResult[]): string {
  let blocker: string | undefined;
  for (const result of results) {
    if (result.action.startsWith("capabilities.")) continue;
    if (result.code === "duplicate_feedback" || result.code === "unattempted" || result.code === "guard_blocked") continue;
    if (result.status === "success" || result.status === "partial") {
      blocker = undefined;
      continue;
    }
    if (result.status === "error" || result.status === "denied" || result.status === "not_supported") blocker = result.summary;
  }
  return blocker ?? "The same tool request was repeated without new work.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function malformedCall(name: string): ActionResult {
  return actionResultSchema.parse({
    action: name || "tool",
    status: "error",
    code: "malformed_tool_call",
    summary: "The tool call could not be read.",
  });
}

function assignedCall(call: AggregatedToolCall, rounds: number): ContextToolCall {
  return {
    id: call.id || `call-${rounds}-${call.index}`,
    name: call.name,
    arguments: call.arguments,
  };
}

export async function runTurn(input: WireOptions & {
  userText: string;
  history: ContextMessage[];
  numCtx: number;
  memory?: MemorySnapshot;
  context: ActionContext;
  gate: RequestGate;
  model: Model;
  registry?: CapabilityRegistry;
  signal?: AbortSignal;
  onUpdate?: (update: TurnUpdate) => void;
  awaitDecision?: (result: ActionResult, call: ContextToolCall) => Promise<ActionResult>;
  instructions?: string;
  /** A single host-bound call uses the ordinary dispatch and approval path with no model round. */
  preparedCall?: ContextToolCall;
  /** A proposed first read still goes through normal resolution, budgets and dispatch. */
  initialSearch?: ContextToolCall;
  /** An empty host probe can hand control back to a scoped source lookup. */
  allowProjectTools?: () => boolean;
  plan?: import("./command-plan").CommandPlan;
  summarizeReads?: (results: readonly ActionResult[]) => string | undefined;
  supportingReads?: (call: ContextToolCall, result: ActionResult) => ContextToolCall[];
  observeResult?: (result: ActionResult) => void;
  terminalResult?: (result: ActionResult) => string | undefined;
  reviewReply?: (content: string) => { feedback: string } | { content: string } | undefined;
  modelToolResult?: (call: ContextToolCall, result: ActionResult) => unknown;
  resolveToolCall?: (call: ContextToolCall) => ContextToolCall | undefined;
  /** A trusted dialogue phase can narrow dispatch even when the turn began with tools. */
  canUseTools?: () => boolean;
  inferenceSource?: InferenceSource;
  renderUserText?: (history: readonly ContextMessage[]) => string;
  budget?: { inference: () => void; tool: () => void };
  runtimeStatus?: RuntimeStatus;
  prelimit?: (counts: { rounds: number; toolRequests: number; queued?: boolean }) => boolean;
}): Promise<TurnOutcome> {
  const registry = input.registry ?? createProductionRegistry();
  const budget = Math.floor(input.numCtx * 0.75) - wireOverheadTokens(input);
  const built = buildTurnContext({
    history: input.history,
    userText: input.userText,
    renderUserText: input.renderUserText,
    toolEvents: [],
    numCtx: input.numCtx,
    tools: input.tools,
    toolDefinitions: input.toolDefinitions,
    ...(input.format ? { format: input.format } : {}),
    ...(input.memory ? { memory: input.memory } : {}),
    ...(input.instructions ? { instructions: input.instructions } : {}),
  });
  if (!built.ok) {
    input.onUpdate?.({
      type: "notice",
      notice: backendNoticeSchema.parse({
        id: `turn:${input.context.turnId ?? input.context.threadId}:capacity`,
        origin: "backend",
        severity: "error",
        code: "turn_capacity",
        message: built.summary.slice(0, 500),
      }),
    });
    const outcome: TurnOutcome = {
      stop: "capacity",
      content: "",
      rounds: 0,
      toolRequests: 0,
      results: [],
      summary: built.summary,
      removedCount: 0,
      contextManifest: built.manifest,
    };
    input.onUpdate?.({
      type: "stop",
      stop: outcome.stop,
      content: "",
      summary: outcome.summary,
    });
    return outcome;
  }

  const messages = built.messages;
  const baseInstructions = messages[0]!.content;
  // [system, ...history, latest user, ...tool rounds]: only the history span may be dropped later.
  let historyMessages = built.messages.length - 2;
  let extraRemoved = 0;
  const results: ActionResult[] = [];
  let previousKey: string | undefined;
  let previousResult: ActionResult | undefined;
  const discoveryResults = new Map<string, ActionResult>();
  let discoveryFeedbackUsed = false;
  const failedInvokes = new Set<string>();
  let repeats = 0;
  let rounds = 0;
  let toolRequests = 0;
  let stateRevision = 0;
  const priorCalls = new Map<string, string>();
  const readKeys = new Set<string>();
  const resultRevisions = new Map<string, number>();
  const compactedMessages = new Set<ContextMessage>();
  const fitMessages = (): void => {
    for (const message of fitToolMessages(messages, budget)) compactedMessages.add(message);
  };
  let wrote = false;
  input.onUpdate?.({ type: "trimmed", removedCount: built.removedCount });

  const currentManifest = (fits = true): ContextManifest => ({
    ...built.manifest,
    fits,
    totalEstimatedTokens: contextTokens(messages) + built.manifest.wireOverheadTokens,
    historyIncludedCount: Math.max(0, historyMessages),
    historyOmittedCount: built.removedCount + extraRemoved,
    toolEventsCount: messages.filter((m) => m.role === "tool").length,
    compactedToolCount: compactedMessages.size,
    mandatoryTokens: contextTokens([messages[0]!, ...messages.slice(historyMessages + 1)]) + built.manifest.wireOverheadTokens,
    sections: [
      { id: "system", label: "System & role instructions", messages: messages.slice(0, 1) },
      { id: "history", label: "Conversation history", messages: messages.slice(1, historyMessages + 1) },
      { id: "user", label: "User / task payload", messages: messages.slice(historyMessages + 1, historyMessages + 2) },
      { id: "tools", label: "Tool rounds (calls and results)", messages: messages.slice(historyMessages + 2) },
    ]
      .map<ContextSectionEstimate>((section) => ({
        id: section.id,
        label: section.label,
        tokens: contextTokens(section.messages),
        bytes: section.messages.reduce(
          (sum, message) =>
            sum +
            Buffer.byteLength(message.content) +
            (message.role === "assistant" && message.toolCalls ? Buffer.byteLength(JSON.stringify(message.toolCalls)) : 0),
          0,
        ),
        includedCount: section.messages.length,
        ...(section.id === "history" ? { omittedCount: built.removedCount + extraRemoved } : {}),
      }))
      .concat(built.manifest.sections.filter((section) => section.id === "wire")),
  });

  const finish = (stop: TurnStop, content: string, summary?: string): TurnOutcome => {
    const outcome: TurnOutcome = {
      stop,
      content,
      rounds,
      toolRequests,
      results,
      summary,
      removedCount: built.removedCount + extraRemoved,
      contextManifest: currentManifest(stop !== "capacity"),
    };
    const notice = turnStopNotice({
      stop,
      summary,
      turnId: input.context.turnId ?? input.context.threadId,
    });
    if (notice) input.onUpdate?.({ type: "notice", notice });
    input.onUpdate?.({ type: "stop", stop, content, summary });
    return outcome;
  };

  const atPrelimit = (queued = false): boolean => input.prelimit?.({ rounds: rounds - (queued ? 1 : 0), toolRequests, queued }) === true;
  const closeEarly = (): TurnOutcome => ({ ...finish("limit", "", PRELIMIT_SUMMARY), prelimit: true });
  const fitStatus = (): boolean => {
    if (!input.runtimeStatus) return true;
    try {
      messages[0]!.content = [baseInstructions, renderRuntimeStatus(input.runtimeStatus, results)].filter(Boolean).join("\n\n");
    } catch {
      return false;
    }
    fitMessages();
    while (contextTokens(messages) > budget && historyMessages > 0) {
      const removed = dropOldestHistoryGroup(messages, historyMessages);
      if (!removed) break;
      historyMessages -= removed;
      extraRemoved += removed;
    }
    return contextTokens(messages) <= budget;
  };

  const initialCall = input.preparedCall ?? input.initialSearch;
  if (initialCall) {
    if (input.signal?.aborted) return finish("cancelled", "", USER_ABORT_NOTICE);
    if (atPrelimit()) return closeEarly();
    const settled = await dispatchCalls([initialCall]);
    if (settled) return settled;
    if (input.initialSearch && results[0] && input.supportingReads) {
      // Only host-bound evidence calls can refine the query. Each level
      // still pays the ordinary tool, cancellation and context budgets.
      let calls = [initialCall];
      for (let depth = 0; depth < 4; depth++) {
        const batch = results.slice(-calls.length);
        if (batch.length !== calls.length) break;
        const reads: ContextToolCall[] = [];
        for (const [i, call] of calls.entries()) reads.push(...input.supportingReads(call, batch[i]!));
        if (!reads.length) break;
        const stopped = await dispatchCalls(reads);
        if (stopped) return stopped;
        calls = reads;
      }
    }
    const summary = input.initialSearch && input.summarizeReads?.(results);
    if (summary) return finish("completed", summary);
    if (input.preparedCall) return finish("failed", "", results.at(-1)?.summary ?? "The prepared command did not settle.");
  }

  while (rounds < DEFAULT_TURN_LIMITS.maxRounds) {
    if (input.signal?.aborted) {
      return finish("cancelled", "", USER_ABORT_NOTICE);
    }
    if (atPrelimit()) return closeEarly();
    if (!fitStatus()) return finish("capacity", "", "The required runtime facts and tool evidence do not fit the context budget.");
    rounds += 1;
    let chunks: unknown[] | undefined;
    const measurement = input.inferenceSource ? inferenceMeasurements.begin(input.inferenceSource) : undefined;
    try {
      input.budget?.inference();
      const queuedAt = Date.now();
      chunks = await input.gate.schedule(
        CHAT_REQUEST_PRIORITY,
        () => {
          // Release the ordinary gate before any closing invocation is scheduled.
          if (atPrelimit(true)) return Promise.resolve(undefined);
          const startedAt = Date.now();
          measurement?.start();
          return input.model(messages, {
            // Ollama can announce a tool after content. Publish only after the
            // completed invocation proves that it contains no tool requests.
            onText: () => undefined,
            signal: input.signal,
            onCompletion: measurement?.complete,
            contextManifest: currentManifest(true),
            queueWaitMs: Math.max(0, startedAt - queuedAt),
          });
        },
        input.signal,
      );
      measurement?.finish(undefined, input.signal?.aborted);
    } catch (error) {
      measurement?.finish(error, input.signal?.aborted || isAbort(error));
      if (input.signal?.aborted || isAbort(error)) {
        return finish("cancelled", "", USER_ABORT_NOTICE);
      }
      throw error;
    }
    if (input.signal?.aborted) {
      return finish("cancelled", "", USER_ABORT_NOTICE);
    }
    if (!chunks) return closeEarly();
    const aggregated = aggregateOllamaToolStream(chunks);
    if (!aggregated.done || aggregated.malformed > 0) {
      return finish("failed", "", silentReply(aggregated));
    }
    if (input.plan) {
      const proposal = !aggregated.toolCalls.length && input.plan.parse(aggregated.content);
      if (!proposal) return finish("failed", "", "The proposed arguments did not match the request.");
      if ("question" in proposal) return finish("completed", proposal.question);
      for (const [index, command] of proposal.calls.entries()) {
        const stopped = await dispatchCalls([{ id: "plan-" + rounds + "-" + index, name: "invoke", arguments: command }]);
        if (stopped) return stopped;
        if (results.at(-1)?.status !== "success") break;
      }
      // The host rebuilds the report from the dispatched commands and their receipts.
      return finish("completed", JSON.stringify({ findings: [], receiptIds: [] }));
    }
    if (aggregated.toolCalls.length === 0) {
      const review = input.reviewReply?.(aggregated.content);
      if (review && "feedback" in review) {
        messages.push({ role: "user", content: review.feedback });
        fitMessages();
        if (contextTokens(messages) > budget) return finish("capacity", "", "The source lookup exceeded its context budget.");
        continue;
      }
      const content = review?.content ?? aggregated.content;
      if (content.trim()) wrote = true;
      if (content) input.onUpdate?.({ type: "text", text: content });
      return finish("completed", content, wrote ? undefined : silentReply(aggregated));
    }

    const calls = aggregated.toolCalls.map(call => assignedCall(call, rounds));
    const settled = await dispatchCalls(calls);
    if (settled) return settled;
  }

  return finish("limit", "", "The turn reached the round limit.");

  async function dispatchCalls(modelCalls: ContextToolCall[]): Promise<TurnOutcome | undefined> {
    if ((input.initialSearch && rounds > 0 && !input.allowProjectTools?.()) || input.tools === false || input.canUseTools?.() === false)
      return finish("failed", "", "A tool-free invocation returned forbidden tool output.");
    // Keep submitted arguments for rejected calls without letting them reach the registry.
    const resolvedCalls = modelCalls.map((call) => input.resolveToolCall ? input.resolveToolCall(call) : call);
    const toolCalls = modelCalls.map((call, index) => resolvedCalls[index] ?? call);
    input.onUpdate?.({
      type: "assistant_tools",
      content: "",
      toolCalls,
    });
    messages.push({
      role: "assistant",
      content: "",
      toolCalls: modelCalls,
    });

    const pushTool = (
      call: ContextToolCall,
      result: ActionResult,
      timing?: { startedAt?: number; finishedAt?: number; durationMs?: number; guard?: GuardEvidence },
    ): boolean => {
      input.observeResult?.(result);
      results.push(result);
      const modelCall = modelCalls[toolCalls.indexOf(call)] ?? call;
      const view = input.modelToolResult?.(modelCall, result) ?? result;
      const content = JSON.stringify(result);
      const toolMessage: ContextToolMessage = {
        role: "tool",
        toolName: modelCall.name || "tool",
        content: view === result ? content : JSON.stringify(view),
      };
      messages.push(toolMessage);
      input.onUpdate?.({
        type: "tool_result",
        toolName: call.name || "tool",
        content,
        result,
        call,
        ...(timing?.startedAt !== undefined ? { startedAt: timing.startedAt } : {}),
        ...(timing?.finishedAt !== undefined ? { finishedAt: timing.finishedAt } : {}),
        ...(timing?.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
        ...(timing?.guard ? { guard: timing.guard } : {}),
      });
      fitMessages();
      // The first fit fills the allowance with history. A tool result must still be able to land, so drop the
      // oldest history groups (never the system prompt, latest user message or this round's tool chain).
      while (contextTokens(messages) > budget && historyMessages > 0) {
        const removed = dropOldestHistoryGroup(messages, historyMessages);
        if (removed === 0) break;
        historyMessages -= removed;
        extraRemoved += removed;
      }
      return contextTokens(messages) > budget;
    };
    const closed = (call: ContextToolCall, summary: string): ActionResult =>
      actionResultSchema.parse({
        action: call.name || "tool",
        status: "cancelled",
        code: "cancelled",
        summary,
      });
    const settleRemaining = (start: number, summary: string): void => {
      for (const rest of toolCalls.slice(start)) pushTool(rest, { ...closed(rest, summary), code: "unattempted" });
    };

    for (let index = 0; index < toolCalls.length; index += 1) {
      if (input.canUseTools?.() === false) {
        settleRemaining(index, "The requested dialogue phase must settle before another action.");
        break;
      }
      const call = toolCalls[index];
      if (!call) continue;
      if (input.signal?.aborted) {
        settleRemaining(index, "The turn was cancelled before this call.");
        return finish("cancelled", "", USER_ABORT_NOTICE);
      }
      if (toolRequests >= DEFAULT_TURN_LIMITS.maxToolRequests) {
        settleRemaining(index, "The tool request limit was reached before this call.");
        return finish("limit", "", "The turn reached the tool request limit.");
      }
      if (atPrelimit()) {
        settleRemaining(index, "Execution is closing before its hard limit; this call was not attempted.");
        return closeEarly();
      }
      const resolvedCall = resolvedCalls[index];
      // Host-bound reads have fixed command IDs and typed arguments. Compare
      // these locally. The durable ledger and owner still canonicalize every
      // dispatch, and free-form tool calls still require catalog resolution.
      const key = input.preparedCall
        ? call.id
        : !resolvedCall
          ? `unresolved:${call.name}:${stableCommandJson(call.arguments)}`
          : input.initialSearch
            ? `${resolvedCall.name}:${stableCommandJson(resolvedCall.arguments)}`
            : await toolKey(registry, resolvedCall.name, resolvedCall.arguments, input.signal);
      if (input.signal?.aborted) return finish("cancelled", "", USER_ABORT_NOTICE);
      // Invalidate observed reads after a successful effect, without extra catalog subprocesses.
      // Mutation replay identities remain unchanged.
      if (
        (call.name.startsWith("capabilities.") || readKeys.has(key)) &&
        resultRevisions.has(key) &&
        resultRevisions.get(key) !== stateRevision
      ) {
        discoveryResults.delete(key);
        failedInvokes.delete(key);
        priorCalls.delete(key);
        if (previousKey === key) {
          previousKey = undefined;
          previousResult = undefined;
        }
      }
      const priorToolCallId = priorCalls.get(key);
      const guard = priorToolCallId ? { priorToolCallId, stateRevision } : undefined;
      repeats = key === previousKey ? repeats + 1 : 1;
      const retainedDiscovery = call.name.startsWith("capabilities.") ? discoveryResults.get(key) : undefined;
      const repeatedFailure = repeats === 1 && call.name === "actions.invoke" && failedInvokes.has(key);
      if (repeats >= 3 || (retainedDiscovery && discoveryFeedbackUsed) || repeatedFailure) {
        const blockedAction =
          call.name === "actions.invoke" && isRecord(call.arguments) && typeof call.arguments.name === "string"
            ? call.arguments.name
            : call.name || "tool";
        const now = Date.now();
        pushTool(
          call,
          actionResultSchema.parse({
            action: blockedAction,
            status: "denied",
            code: "guard_blocked",
            summary: "Blocked: same request repeated without new work.",
          }),
          { startedAt: now, finishedAt: now, durationMs: 0, guard },
        );
        settleRemaining(index + 1, "Execution stopped after a repeated request was blocked by the guard.");
        return finish("no_progress", "", stalledSummary(results));
      }
      toolRequests += 1;
      const retainedResult = retainedDiscovery ?? (repeats === 2 ? previousResult : undefined);
      if (retainedResult) {
        // One recovery opportunity for all discovery, including repeats after other categories.
        // Retain the matching result, never the last unrelated call, and never redispatch it.
        if (retainedDiscovery) discoveryFeedbackUsed = true;
        previousKey = key;
        previousResult = retainedResult;
        const now = Date.now();
        if (
          pushTool(
            call,
            {
              ...retainedResult,
              code: "duplicate_feedback",
              summary: [
                "Previous result retained; no new execution.",
                ...(["web.search", "web.next", "web.read", "files.search", "files.next"].includes(retainedResult.action)
                  ? [
                      "The retained result contains retrieved evidence. Read a source, make a justified refinement, or finish from that evidence; do not repeat the same retrieval.",
                    ]
                  : retainedDiscovery
                    ? [
                        "Do not repeat discovery again. Invoke a matching command using the returned syntax, or finish with the verified limitations if no available command can answer the request.",
                      ]
                    : []),
                retainedResult.summary,
              ]
                .join(" ")
                .slice(0, 4000),
            },
            { startedAt: now, finishedAt: now, durationMs: 0, guard },
          )
        ) {
          settleRemaining(index + 1, "The context budget was reached before this call.");
          return finish("capacity", "", "The tool results exceed the context budget.");
        }
        continue;
      }
      previousKey = key;
      priorCalls.set(key, call.id);
      let result: ActionResult;
      const callStartedAt = Date.now();
      try {
        input.budget?.tool();
        result =
          resolvedCall && call.name && isRecord(call.arguments)
            ? await dispatchModelTool(registry, call.name, call.arguments, {
                ...input.context,
                toolCallId: call.id,
                signal: input.signal,
              })
            : malformedCall(call.name);
      } catch (error) {
        const callFinishedAt = Date.now();
        pushTool(
          call,
          {
            action: call.name || "tool",
            status: "error",
            code: "interrupted",
            summary: "The call was interrupted. Inspect recorded receipts before retrying effects.",
          },
          {
            startedAt: callStartedAt,
            finishedAt: callFinishedAt,
            durationMs: Math.max(0, callFinishedAt - callStartedAt),
          },
        );
        settleRemaining(index + 1, "The turn stopped before this call.");
        return finish(
          input.signal?.aborted ? "cancelled" : "failed",
          "",
          (error instanceof Error ? error.message : "Command failed").slice(0, 500),
        );
      }
      if (result.status === "requires_confirmation") {
        input.observeResult?.(result);
        input.onUpdate?.({
          type: "approval",
          toolName: call.name || "tool",
          result,
          call,
        });
        if (!input.awaitDecision) {
          const callFinishedAt = Date.now();
          pushTool(call, result, {
            startedAt: callStartedAt,
            finishedAt: callFinishedAt,
            durationMs: Math.max(0, callFinishedAt - callStartedAt),
          });
          settleRemaining(index + 1, "A prior call is awaiting confirmation.");
          return finish("paused", "", "A mutation is waiting for confirmation.");
        }
        try {
          result = await input.awaitDecision(result, call);
        } catch (error) {
          const cancelled = input.signal?.aborted || isAbort(error);
          const callFinishedAt = Date.now();
          pushTool(call, closed(call, cancelled ? USER_ABORT_NOTICE : "Confirmation could not settle; inspect the operation receipt."), {
            startedAt: callStartedAt,
            finishedAt: callFinishedAt,
            durationMs: Math.max(0, callFinishedAt - callStartedAt),
          });
          settleRemaining(index + 1, "The turn stopped before this call.");
          return finish(cancelled ? "cancelled" : "failed", "", cancelled ? USER_ABORT_NOTICE : "Confirmation failed.");
        }
      }
      const callFinishedAt = Date.now();
      if (
        pushTool(call, result, {
          startedAt: callStartedAt,
          finishedAt: callFinishedAt,
          durationMs: Math.max(0, callFinishedAt - callStartedAt),
        })
      ) {
        settleRemaining(index + 1, "The context budget was reached before this call.");
        return finish("capacity", "", "The required instructions, user message, and tool results do not fit the context budget.");
      }
      if (call.name === "actions.invoke" && (result.status === "error" || result.status === "denied" || result.status === "not_supported"))
        failedInvokes.add(key);
      previousResult = result;
      if (call.name.startsWith("capabilities.")) discoveryResults.set(key, result);
      if (result.activity === "read" || result.activity === "search") readKeys.add(key);
      resultRevisions.set(key, stateRevision);
      // A successful effect invalidates retained observations. Pure reads do not create fictitious revisions.
      if (["success", "partial"].includes(result.status) && result.activity === "change") stateRevision += 1;
      const terminal = input.terminalResult?.(result);
      if (terminal !== undefined) {
        settleRemaining(index + 1, "The step reached a terminal command result before this call.");
        return finish("completed", terminal);
      }
    }
    return undefined;
  }
}

/** Removes the oldest history message and any tool messages that belong to it; returns how many were removed. */
function dropOldestHistoryGroup(messages: ContextMessage[], historyMessages: number): number {
  let count = 1;
  while (count < historyMessages && messages[1 + count]?.role === "tool") count += 1;
  messages.splice(1, count);
  return count;
}

function silentReply(aggregated: AggregatedOllamaStream): string {
  if (aggregated.malformed > 0) return "Ollama's reply could not be read.";
  if (!aggregated.done) return "Ollama closed the stream before a reply.";
  return "Ollama finished without a written reply.";
}

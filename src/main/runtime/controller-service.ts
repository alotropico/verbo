import { app } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ChatEvent, ExchangeRound } from "../../shared/chat-ipc";
import { FILE_MUTATION_LIMITS } from "../../shared/file-mutation";
import { routeUtterance } from "../../shared/local-commands";
import { registryForDatabase } from "../capabilities/catalog";
import { getDatabase } from "../db/database";
import { loadThreadHistory } from "../db/history";
import { createMemoryStore } from "../db/memory";
import { createScopeStore } from "../db/scopes";
import { expandHistoryWithTurnEvents } from "../db/turn-events";
import { createAssetStore } from "../files/asset-store";
import { decideOperation } from "../files/mutation-plan";
import { operationSession } from "../files/mutation-ports";
import {
  ollamaChatBody,
  streamOllamaTurn,
} from "../services/ollama-turn-stream";
import { GrokFallback } from "../services/grok-fallback";
import { loadSettings } from "../services/settings-store";
import { resolveApproval, waitForApproval } from "./approval-wait";
import { createTurnController, type TurnWork } from "./controller";
import { executeLocalCommand } from "./local-command";
import { refreshModelVision } from "./model-vision";
import { ollamaRequestGate } from "./ollama-gate";
import { toOllamaMessages, withUserImages } from "./ollama-wire";
import { turnDispatcher } from "./queue-service";
import { runTurn } from "./turn";
import { noteLiveOperation } from "./turn-session";
import { liveTurnIds } from "./turn-session";
import { loadDiagnosticSettings } from "../services/diagnostic-settings";
import { runWorkflowTurn } from "./workflow-runner";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { readGuidanceAssignments } from "../agents/guidance";
import { prepareInvocation, readCompatibilityCatalog } from "../agents/preparation";
import type { ContextSource } from "../agents/cts";
import { productionWebBindingResolver } from "../web/compose";
import { getVisualRunner } from "../runner/session";
import { VISIBLE_RUNNER_ACTIONS } from "../runner/registry";
import { recordExchangeTrace, saveExchangeTrace, saveModelExchange, withExchangeAgent, withModelExchanges } from "./model-exchange";

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) =>
      part &&
      typeof part === "object" &&
      "text" in part &&
      typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

export const runControllerWork: TurnWork = (input) =>
  withModelExchanges(
    (record) => saveModelExchange(getDatabase(), input.envelope, record, { settings: loadDiagnosticSettings(), protectedTurnIds: liveTurnIds() }),
    () =>
      runWork({
        ...input,
        persist: (kind, payload) => {
          input.persist(kind, payload);
          if (kind === "stage" || kind === "backend_notice" || kind === "tool_result") recordExchangeTrace(kind, { value: payload });
        },
      }),
    (record) => saveExchangeTrace(getDatabase(), input.envelope, record, { settings: loadDiagnosticSettings(), protectedTurnIds: liveTurnIds() }),
    () => {
      const notice = {
        id: `diagnostics:${input.envelope.turnId}`,
        origin: "backend" as const,
        severity: "warning" as const,
        code: "diagnostic_save_failed",
        message: "Some diagnostic details could not be saved. The task can continue, but its inspector may be incomplete.",
      };
      input.emit({ type: "backend_notice", notice });
      input.persist("backend_notice", notice);
    },
  );

const runWork: TurnWork = async ({
  envelope,
  signal,
  emit,
  persist,
  checkpointPresentation,
}) => {
  const database = getDatabase();
  const runner = getVisualRunner();
  runner?.authorizeWork(envelope);
  const dispatcher = turnDispatcher();
  const { threadId, turnId } = envelope;
  const registry = registryForDatabase(database);
  const awaitApproval = async (
    result: import("../../shared/action-contract").ActionResult,
  ): Promise<import("../../shared/action-contract").ActionResult> => {
    const operationId = result.operationId;
    if (!operationId) return result;
    dispatcher.awaitApproval(turnId);
    noteLiveOperation(turnId, operationId);
    const pending = waitForApproval(operationId, turnId, signal);
    const timer = setTimeout(() => {
      void decideOperation({
        database,
        scopes: createScopeStore(database),
        operationId,
        threadId,
        sessionId: operationSession(),
        decision: "deny",
      }).then((expired) => resolveApproval(operationId, expired));
    }, FILE_MUTATION_LIMITS.planTtlMs + 50);
    const approvalStarted = Date.now();
    try {
      return await pending;
    } finally {
      clearTimeout(timer);
      dispatcher.settleApproval(turnId);
      emit({
        type: "trace_clock",
        approvalDeltaMs: Math.max(0, Date.now() - approvalStarted),
      });
    }
  };
  if (routeUtterance(envelope.text, envelope.source).kind !== "model") {
    const result = await executeLocalCommand({
      text: envelope.text,
      source: envelope.source,
      threadId,
      store: createMemoryStore(database),
      registry,
      turnId,
      signal,
    });
    if (result.receipt) {
      let receipt = result.receipt;
      const toolCallId = receipt.receiptId ?? `${turnId}:command`;
      const commandEvent = (type: "approval" | "tool_result"): ChatEvent => ({
        type,
        toolCallId,
        name: "actions.invoke",
        args: { name: receipt.action, args: {} },
        result: receipt,
      });
      const call = { id: toolCallId, name: "actions.invoke", arguments: { name: receipt.action, args: {} } };
      persist("assistant_tools", { content: "", toolCalls: [call] });
      emit({ type: "tools", content: "", calls: [call] });
      if (receipt.status === "requires_confirmation") {
        persist("tool_result", { toolName: call.name, toolCallId, content: JSON.stringify(receipt) });
        emit(commandEvent("approval"));
        receipt = await awaitApproval(receipt);
      }
      persist("tool_result", {
        toolName: "actions.invoke",
        toolCallId,
        content: JSON.stringify(receipt),
      });
      emit(commandEvent("tool_result"));
      emit({ type: "delta", text: receipt.summary });
    } else emit({ type: "delta", text: result.summary });
    if (result.newThread || result.openMemory)
      emit({
        type: "local_command",
        ...(result.newThread ? { newThread: true } : {}),
        ...(result.openMemory ? { openMemory: true } : {}),
      });
    return { stop: signal.aborted ? "cancelled" : "completed" };
  }
  const settings = loadSettings();
  if (process.env.VERBO_WORKFLOW_V1 !== "0") {
    const resolveWebBinding = process.env.VERBO_HIDDEN_TEST_ROOT && process.env.VERBO_TRIAL_LOCAL_SOURCES === "1"
      ? undefined : productionWebBindingResolver(app.getAppPath());
    const assets = createAssetStore(
      database,
      join(app.getPath("userData"), "attachments"),
    );
    return runWorkflowTurn({
      grokFallback: settings.grokFallback && !runner && !envelope.attachmentIds.length
        ? new GrokFallback(() => loadSettings().grokFallback === true, undefined,
            (family) => persist("model_fallback", { family }))
        : undefined,
      envelope,
      signal,
      emit,
      persist,
      checkpointPresentation,
      database,
      settings,
      assets,
      registry,
      gate: ollamaRequestGate,
      awaitDecision: awaitApproval,
      resolveWebBinding,
      guidance: readGuidanceAssignments(
        join(app.getPath("userData"), "agent-guidance.json"),
      ),
      ...(runner ? { actionCeiling: VISIBLE_RUNNER_ACTIONS } : {}),
    });
  }
  const all = loadThreadHistory(database, threadId).messages;
  const byId = new Map(all.map((item) => [item.message.id, item]));
  const branch: typeof all = [];
  let parent = envelope.branchAnchor;
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const item = byId.get(parent);
    if (!item) break;
    branch.unshift(item);
    parent = item.parentId ?? undefined;
  }
  const history = expandHistoryWithTurnEvents(
    database,
    branch.flatMap((item) =>
      item.message.role === "assistant" || item.message.role === "user"
        ? [
            {
              id: item.message.id,
              role: item.message.role,
              content: textContent(item.message.content),
            },
          ]
        : [],
    ),
  );
  const assets = createAssetStore(
    database,
    join(app.getPath("userData"), "attachments"),
  );
  signal.throwIfAborted();
  const vision = await refreshModelVision(settings.model);
  signal.throwIfAborted();
  const images = vision
    ? assets.imagePayloads(threadId, envelope.attachmentIds)
    : [];
  const excerpt = assets.excerpt(threadId, envelope.attachmentIds);
  const memory = createMemoryStore(database).snapshot(threadId);
  const notesSources: ContextSource[] = [
    {
      id: "memory_notes",
      kind: "data",
      audience: ["commander"],
      text: [...memory.alwaysGlobal, ...memory.alwaysThread].join("\n"),
    },
  ];
  const userText = excerpt ? `${envelope.text}\n\n${excerpt}` : envelope.text;
  const prepared = prepareInvocation({
    purpose: "compat",
    catalog: readCompatibilityCatalog(registry),
    userText,
    history,
    sources: notesSources,
    invocationId: randomUUID(),
  });
  const rounds: ExchangeRound[] = [];
  try {
    return await runTurn({
      inferenceSource: {
        threadId,
        turnId,
        invocationId: prepared.policy.id,
        agentId: "commander",
        work: "foreground",
        model: settings.model,
        numCtx: settings.numCtx,
      },
      userText: prepared.task as string,
      instructions: prepared.instructions,
      tools: true,
      history: prepared.history,
      numCtx: settings.numCtx,
      memory,
      registry,
      context: {
        actor: "model",
        threadId,
        turnId,
        invocation: prepared.policy,
      },
      gate: ollamaRequestGate,
      signal,
      awaitDecision: awaitApproval,
      onUpdate: (update) => {
        if (update.type === "notice") {
          persist("backend_notice", update.notice);
          emit({ type: "backend_notice", notice: update.notice });
        }
        if (update.type === "trimmed" && update.removedCount)
          emit({ type: "context_trimmed", removedCount: update.removedCount });
        if (update.type === "text") emit({ type: "delta", text: update.text });
        if (update.type === "assistant_tools") {
          persist("assistant_tools", {
            content: update.content,
            toolCalls: update.toolCalls,
          });
          emit({
            type: "tools",
            content: update.content,
            calls: update.toolCalls,
          });
        }
        if (update.type === "approval") {
          dispatcher.awaitApproval(turnId);
          if (update.result.operationId)
            noteLiveOperation(turnId, update.result.operationId);
        }
        if (update.type === "approval" || update.type === "tool_result") {
          persist("tool_result", {
            toolName: update.toolName,
            toolCallId: update.call.id,
            content: update.type === "tool_result" ? update.content : JSON.stringify(update.result),
          });
          emit({
            type: update.type === "approval" ? "approval" : "tool_result",
            toolCallId: update.call.id,
            name: update.call.name,
            args: update.call.arguments,
            result: update.result,
          });
        }
        if (update.type === "stop" && update.content)
          persist("assistant_text", { content: update.content });
      },
      model: async (messages, hooks) => {
        const wire = withUserImages(toOllamaMessages(messages), images);
        const response = await withExchangeAgent(
          {
            agentId: prepared.agentId,
            purpose: prepared.purpose,
            invocationId: prepared.policy.id,
            modelProfileId: prepared.modelProfileId,
          },
          () => streamOllamaTurn(wire, settings, hooks.signal ?? signal, hooks.onText, { onCompletion: hooks.onCompletion }),
        );
        rounds.push({
          context: structuredClone(messages),
          request: ollamaChatBody(wire, settings),
          response,
        });
        return response;
      },
    });
  } finally {
    if (rounds.length)
      emit({
        type: "exchange",
        interaction: {
          assistantMessageId: envelope.assistantMessageId,
          threadId,
          rounds,
        },
      });
  }
};

let singleton: ReturnType<typeof createTurnController> | undefined;
export function turnController(): ReturnType<typeof createTurnController> {
  if (!singleton) {
    singleton = createTurnController({
      database: getDatabase(),
      dispatcher: turnDispatcher(),
      work: runControllerWork,
    });
    createWorkflowExecutionStore(getDatabase()).reconcileInterrupted();
    singleton.recoverFinalizations();
  }
  return singleton;
}

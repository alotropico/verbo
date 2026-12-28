import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import type {
  ModelExchange,
  ExchangeInspection,
  ExchangeAgent,
  ExchangeTrace,
  ContextManifest,
  ModelGenerationSettings,
  ModelInvocationMetrics,
} from "../../shared/model-exchange";
import { estimateTokens } from "../services/history-trim";
import { saveTokenUsage } from "../db/token-usage";
import { generationLength, promptEstimate, tokenUsage } from "./token-usage";
import { activeInvocation } from "../agents/policy";
import { redactDiagnostics } from "../../shared/diagnostic-redaction";
import { writeDiagnostic, type DiagnosticWritePolicy } from "./diagnostic-storage";

const RECORD_LIMIT = 8 * 1024 * 1024;
const TURN_LIMIT = 32 * 1024 * 1024;
const scope = new AsyncLocalStorage<{
  save: (record: ModelExchange) => void;
  saveTrace?: (record: ExchangeTrace) => void;
  bytes: number;
  order: number;
  onSaveFailure?: () => void;
  saveFailed?: boolean;
}>();
export type ExchangeAgentContext = ExchangeAgent & {
  configuredSettings?: ModelGenerationSettings;
  effectiveSettings?: ModelGenerationSettings;
  contextManifest?: ContextManifest;
  queueWaitMs?: number;
};
const role = new AsyncLocalStorage<ExchangeAgentContext>();
const commandSpan = new AsyncLocalStorage<string>();

export function recordCommandResolution(input: { toolCallId?: string; submitted: { name: string; args: unknown };
  resolved?: { name: string; args: unknown }; deniedCode?: string }): void {
  recordExchangeTrace("command_resolution", input, { spanId: commandSpan.getStore(), label: input.resolved?.name ?? input.submitted.name });
}

export function withModelExchanges<T>(
  save: (record: ModelExchange) => void,
  work: () => T,
  saveTrace?: (record: ExchangeTrace) => void,
  onSaveFailure?: () => void,
): T {
  return scope.run({ save, saveTrace, onSaveFailure, bytes: 0, order: 0 }, () => {
    recordExchangeTrace("capture_started", { version: 1 });
    return work();
  });
}

function diagnosticSaveFailed(): void {
  const current = scope.getStore();
  if (!current || current.saveFailed) return;
  current.saveFailed = true;
  try { current.onSaveFailure?.(); } catch { /* Observation cannot fail the user's task. */ }
}

export function withExchangeAgent<T>(agent: ExchangeAgentContext, work: () => T): T {
  return role.run(agent, work);
}

export async function captureAgentInvocation<T extends { stop: string }>(agent: ExchangeAgent, work: () => Promise<T>): Promise<T> {
  return withExchangeAgent(agent, async () => {
    recordExchangeTrace("agent_dispatch", { invocationId: agent.invocationId });
    try {
      const result = await work();
      recordExchangeTrace("agent_return", { invocationId: agent.invocationId, stop: result.stop });
      return result;
    } catch (error) {
      recordExchangeTrace("agent_return", { invocationId: agent.invocationId, stop: "failed" });
      throw error;
    }
  });
}

function exchangeAgent(): ExchangeAgent | undefined {
  const policy = activeInvocation();
  const stored = role.getStore();
  if (stored) {
    const { configuredSettings: _c, effectiveSettings: _e, contextManifest: _m, queueWaitMs: _q, ...agentOnly } = stored;
    void _c;
    void _e;
    void _m;
    void _q;
    return agentOnly;
  }
  return policy
    ? {
        agentId: policy.agentId,
        invocationId: policy.id,
        attribution: policy.attribution,
      }
    : undefined;
}

/** Observations only: never grant authority or change execution if serialization/storage fails. */
export function recordExchangeTrace(
  kind: ExchangeTrace["kind"],
  payload: unknown,
  correlation: Pick<ExchangeTrace, "spanId" | "parentSpanId" | "label"> = {},
): void {
  const current = scope.getStore();
  if (!current?.saveTrace) return;
  try {
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    const full = bytes <= RECORD_LIMIT && current.bytes + bytes <= TURN_LIMIT;
    const record: ExchangeTrace = {
      id: randomUUID(),
      order: ++current.order,
      createdAt: Date.now(),
      kind,
      capture: full ? "full" : "omitted-limit",
      payload: full ? payload : null,
      agent: exchangeAgent(),
      ...correlation,
    };
    if (full) current.bytes += bytes;
    current.saveTrace(record);
  } catch {
    diagnosticSaveFailed();
  }
}

export async function captureCommand<T>(name: string, args: unknown, work: () => Promise<T>): Promise<T> {
  if (!scope.getStore()?.saveTrace) return work();
  const spanId = randomUUID();
  const correlation = { spanId, parentSpanId: commandSpan.getStore(), label: name.slice(0, 160) };
  recordExchangeTrace("command_input", { name, args }, correlation);
  return commandSpan.run(spanId, async () => {
    try {
      const result = await work();
      recordExchangeTrace("command_output", { name, result }, correlation);
      return result;
    } catch (error) {
      try {
        recordExchangeTrace("command_output", { name, error: String(error) }, correlation);
      } catch {
        /* Even a non-stringifiable thrown value must retain its original identity. */
      }
      throw error;
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Effective settings are read from the exact request body only. A field the request did not send stays absent
 * (the provider default applied); configured values are never copied in as if they had been sent.
 */
function deriveEffectiveSettings(
  parsedRequest: Record<string, unknown> | null,
  known?: Pick<ModelGenerationSettings, "profileId" | "timeoutMs">,
): ModelGenerationSettings | undefined {
  if (!parsedRequest || typeof parsedRequest.model !== "string") return undefined;
  const options = isRecord(parsedRequest.options) ? parsedRequest.options : {};
  return {
    model: parsedRequest.model,
    ...(known?.profileId ? { profileId: known.profileId } : {}),
    ...(typeof options.temperature === "number" ? { temperature: options.temperature } : {}),
    ...(typeof parsedRequest.think === "boolean" ? { think: parsedRequest.think } : {}),
    ...(typeof options.num_ctx === "number" ? { numCtx: options.num_ctx } : {}),
    ...(typeof parsedRequest.keep_alive === "string" ? { keepAlive: parsedRequest.keep_alive } : {}),
    ...(known?.timeoutMs !== undefined ? { timeoutMs: known.timeoutMs } : {}),
    tools: Array.isArray(parsedRequest.tools) && parsedRequest.tools.length > 0,
    hasFormat: parsedRequest.format !== undefined,
  };
}

function extractMetrics(input: {
  request: Record<string, unknown> | null;
  response: readonly unknown[];
  effectiveSettings?: ModelGenerationSettings;
  contextManifest?: ContextManifest;
  startedAt: number;
  finishedAt: number;
  queueWaitMs?: number;
}): ModelInvocationMetrics {
  const doneChunk = [...input.response].reverse().find((chunk) => isRecord(chunk) && chunk.done === true) as
    Record<string, unknown> | undefined;
  const numField = (key: string): number | null =>
    doneChunk && typeof doneChunk[key] === "number" && Number.isFinite(doneChunk[key]) ? (doneChunk[key] as number) : null;
  const promptTokens = numField("prompt_eval_count");
  const generatedTokens = numField("eval_count");
  const assignedContextWindow = input.effectiveSettings?.numCtx ?? input.contextManifest?.numCtx ?? null;
  const estimatedPromptTokens =
    input.contextManifest?.totalEstimatedTokens ?? (input.request ? promptEstimate(input.request) : 0);
  const promptBudgetTokens =
    input.contextManifest?.budgetTokens ?? (assignedContextWindow !== null ? Math.floor(assignedContextWindow * 0.75) : 0);
  const usedPromptTokens = promptTokens ?? estimatedPromptTokens;
  const contextUtilizationRatio =
    assignedContextWindow !== null && assignedContextWindow > 0 ? Math.min(1, Math.max(0, usedPromptTokens / assignedContextWindow)) : 0;
  return {
    promptTokens,
    generatedTokens,
    estimatedPromptTokens,
    assignedContextWindow,
    promptBudgetTokens,
    contextUtilizationRatio,
    utilizationBasis: promptTokens !== null ? "provider" : "estimated",
    wallTimeMs: Math.max(0, input.finishedAt - input.startedAt),
    queueWaitMs: input.queueWaitMs ?? null,
    loadDurationNs: numField("load_duration"),
    promptEvalDurationNs: numField("prompt_eval_duration"),
    evalDurationNs: numField("eval_duration"),
    totalDurationNs: numField("total_duration"),
    doneReason: doneChunk && typeof doneChunk.done_reason === "string" ? doneChunk.done_reason : null,
  };
}

/** Optional diagnostics cannot fail execution or change transport/authority. */
export function beginModelExchange(
  body: string,
  meta?: {
    remoteFamily?: string;
    configuredSettings?: ModelGenerationSettings;
    effectiveSettings?: ModelGenerationSettings;
    contextManifest?: ContextManifest;
    queueWaitMs?: number;
  },
):
  | {
      remoteUsage: (prompt: string, response: { text: string; prompt?: number; generated?: number; total?: number }) => void;
      chunk: (value: unknown) => void;
      http: (status: number) => void;
      finish: (error?: unknown, cancelled?: boolean, timedOut?: boolean) => void;
    }
  | undefined {
  const current = scope.getStore();
  if (!current) return;
  const policy = activeInvocation();
  const roleCtx = role.getStore();
  let bytes = Buffer.byteLength(body);
  let parsedRequest: Record<string, unknown> | null = null;
  try {
    parsedRequest = JSON.parse(body) as Record<string, unknown>;
  } catch {
    parsedRequest = null;
  }
  const configuredSettings = meta?.configuredSettings ?? roleCtx?.configuredSettings;
  const knownSettings = meta?.effectiveSettings ?? roleCtx?.effectiveSettings ?? configuredSettings;
  const effectiveSettings = deriveEffectiveSettings(parsedRequest, knownSettings);
  const contextManifest = meta?.contextManifest ?? roleCtx?.contextManifest;
  const queueWaitMs = meta?.queueWaitMs ?? roleCtx?.queueWaitMs;
  const record: ModelExchange = {
    id: randomUUID(),
    ...(meta?.remoteFamily ? { remoteFamily: meta.remoteFamily } : {}),
    startedAt: Date.now(),
    startedOrder: ++current.order,
    agent: exchangeAgent(),
    status: "running",
    capture: "full",
    ...(configuredSettings ? { configuredSettings } : {}),
    ...(effectiveSettings ? { effectiveSettings } : {}),
    ...(contextManifest ? { contextManifest } : {}),
    request: null,
    response: [],
    ...(policy
      ? {
          invocation: {
            id: policy.id,
            agentId: policy.agentId,
            allowed: policy.allowed,
            discoverable: policy.discoverable,
            forbidden: policy.forbidden,
            attribution: policy.attribution,
          },
        }
      : {}),
  };
  const withinLimit = (): boolean => bytes <= RECORD_LIMIT && current.bytes + bytes <= TURN_LIMIT;
  const omit = (): void => {
    record.capture = "omitted-limit";
    record.request = null;
    record.response = [];
  };
  if (withinLimit()) record.request = parsedRequest;
  else omit();
  const save = (): void => {
    try {
      current.save(record);
    } catch {
      diagnosticSaveFailed();
    }
  };
  save();
  let finished = false;
  let completed = false;
  let doneChunk: unknown;
  let outputCharacters = 0;
  return {
    remoteUsage(prompt, response): void {
      // Record usage before contract validation. A rejected result still consumed tokens.
      record.tokenUsage = tokenUsage(response, estimateTokens(prompt), response.text.length);
    },
    chunk(value): void {
      outputCharacters += generationLength(value);
      if (value && typeof value === "object" && "done" in value && value.done === true) {
        completed = true;
        doneChunk = value;
      }
      if (record.capture !== "full") return;
      bytes += Buffer.byteLength(JSON.stringify(value));
      if (withinLimit()) record.response.push(value);
      else omit();
    },
    http(status): void {
      record.httpStatus = status;
    },
    finish(error, cancelled, timedOut): void {
      if (finished) return;
      finished = true;
      record.finishedAt = Date.now();
      record.finishedOrder = ++current.order;
      const isTimeout =
        timedOut === true ||
        (error instanceof DOMException && error.name === "TimeoutError") ||
        (isRecord(error) && error.code === "model_timeout");
      record.status = isTimeout
        ? "timed_out"
        : cancelled
          ? "cancelled"
          : error !== undefined
            ? "failed"
            : completed
              ? "completed"
              : "incomplete";
      record.metrics = extractMetrics({
        request: parsedRequest,
        response: doneChunk !== undefined ? [doneChunk] : record.response,
        effectiveSettings,
        contextManifest,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt,
        queueWaitMs,
      });
      if (!record.tokenUsage && (completed || outputCharacters > 0)) {
        record.tokenUsage = tokenUsage(
          { prompt: record.metrics.promptTokens, generated: record.metrics.generatedTokens },
          record.metrics.estimatedPromptTokens, outputCharacters,
        );
      }
      if (error !== undefined) {
        if (isRecord(error) && typeof error.code === "string") {
          record.errorCode = error.code;
        }
        const text = String(error);
        bytes += Buffer.byteLength(text);
        record.error = withinLimit() ? text : "Error details exceeded the capture limit.";
      }
      if (!withinLimit()) omit();
      current.bytes += record.capture === "full" ? bytes : 0;
      save();
    },
  };
}

export function saveExchangeTrace(
  database: DatabaseSync,
  identity: { threadId: string; assistantMessageId: string; turnId: string },
  record: ExchangeTrace,
  policy?: DiagnosticWritePolicy,
): void {
  writeDiagnostic(database, identity, "exchange_trace", record, policy);
}

export function saveModelExchange(
  database: DatabaseSync,
  identity: { threadId: string; assistantMessageId: string; turnId: string },
  record: ModelExchange,
  policy?: DiagnosticWritePolicy,
): void {
  // Usage must outlive diagnostics and must not depend on their byte budget.
  if (record.tokenUsage && record.status !== "running") {
    saveTokenUsage(database, {
      id: "model-exchange:" + record.id, threadId: identity.threadId, messageId: identity.assistantMessageId,
      model: record.effectiveSettings?.model ?? record.configuredSettings?.model ?? "Unknown model",
      remoteFamily: record.remoteFamily, usage: record.tokenUsage,
    });
  }
  writeDiagnostic(database, identity, "model_exchange", record, policy);
}

function* exchangeRows(
  database: DatabaseSync,
  identity: { threadId: string; messageId: string },
): Generator<() => void, ExchangeInspection> {
  const { threadId, messageId } = identity;
  const messageRow = database
    .prepare("SELECT content_json FROM messages WHERE thread_id=? AND id=? AND role='assistant'")
    .get(threadId, messageId) as { content_json?: unknown } | undefined;
  const owned =
    messageRow ??
    database.prepare("SELECT 1 FROM turn_events WHERE thread_id=? AND message_id=? AND kind='admission' LIMIT 1").get(threadId, messageId);
  if (!owned) throw new Error("This reply does not belong to the selected chat.");
  const rows = database
    .prepare("SELECT id FROM turn_events WHERE thread_id=? AND message_id=? ORDER BY created_at,seq")
    .all(threadId, messageId);
  const result: ExchangeInspection = { ...identity, viewPolicy: "redacted", requests: [], events: [] };
  const read = database.prepare(
    "SELECT kind,seq,created_at,payload_json,attribution_json FROM turn_events WHERE id=? AND thread_id=? AND message_id=?",
  );
  for (const key of rows) {
    yield () => {
      const row = read.get(key.id, threadId, messageId);
      if (!row) throw new Error("This exchange record is no longer available. Refresh the inspector.");
      const payload: unknown = redactDiagnostics(JSON.parse(String(row.payload_json)));
      if (row.kind === "model_exchange") result.requests.push(payload as ModelExchange);
      else if (row.kind === "exchange_trace") (result.trace ??= []).push(payload as ExchangeTrace);
      else
        result.events.push({
          kind: String(row.kind),
          sequence: Number(row.seq),
          createdAt: Number(row.created_at),
          payload,
          attribution: row.attribution_json ? (JSON.parse(String(row.attribution_json)) as unknown) : null,
        });
    };
  }
  const hasSavedExecutionTrace = typeof messageRow?.content_json === "string" && messageRow.content_json.includes('"execution-trace"');
  result.detailsStatus =
    result.requests.length > 0 || (result.trace && result.trace.length > 0)
      ? "available"
      : result.events.length > 0 || hasSavedExecutionTrace
        ? "expired"
        : "not_captured";
  return result;
}

/**
 * Purge detailed diagnostic payloads (`model_exchange` and `exchange_trace`) while preserving
 * assistant messages, compact `execution-trace` parts, and core turn events.
 */
export function purgeTurnDiagnostics(
  database: DatabaseSync,
  options: { threadId?: string; messageId?: string; olderThanMs?: number } = {},
): { deletedRows: number } {
  const clauses = ["kind IN ('model_exchange', 'exchange_trace')"];
  const params: (string | number)[] = [];
  if (options.threadId) {
    clauses.push("thread_id = ?");
    params.push(options.threadId);
  }
  if (options.messageId) {
    clauses.push("message_id = ?");
    params.push(options.messageId);
  }
  if (options.olderThanMs !== undefined) {
    clauses.push("created_at < ?");
    params.push(Date.now() - options.olderThanMs);
  }
  const res = database.prepare(`DELETE FROM turn_events WHERE ${clauses.join(" AND ")}`).run(...params);
  return { deletedRows: Number(res.changes) };
}

export function readModelExchanges(database: DatabaseSync, identity: { threadId: string; messageId: string }): ExchangeInspection {
  const rows = exchangeRows(database, identity);
  let next = rows.next();
  while (!next.done) {
    next.value();
    next = rows.next();
  }
  return next.value;
}

/** Keep large diagnostic reads from monopolizing Electron main. No polling or persistent cache. */
export async function readModelExchangesAsync(
  database: DatabaseSync,
  identity: { threadId: string; messageId: string },
): Promise<ExchangeInspection> {
  const rows = exchangeRows(database, identity);
  let next = rows.next();
  let deadline = performance.now() + 8;
  while (!next.done) {
    next.value();
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + 8;
    }
    next = rows.next();
  }
  return next.value;
}

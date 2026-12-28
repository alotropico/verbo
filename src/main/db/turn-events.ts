import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { backendNoticeSchema } from "../../shared/backend-notice";
import type { ChatMessage } from "../../shared/chat-ipc";
import type { ContextMessage } from "../runtime/context-builder";
import { finalizationSchema } from "../runtime/controller";
import { turnEnvelopeSchema } from "../runtime/turn-envelope";
import {
  stageEventSchema,
  routingStageSchema,
  attributionSchema,
  type WorkflowAttribution,
} from "../../shared/workflows";

const toolCallSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(128),
  arguments: z.unknown(),
});

const assistantToolsPayload = z
  .object({
    content: z.string(),
    toolCalls: z.array(toolCallSchema).max(20),
  })
  .strict();

const toolResultPayload = z
  .object({
    toolName: z.string().min(1).max(128),
    content: z.string(),
    toolCallId: z.string().min(1).max(128).optional(),
    guard: z.object({ priorToolCallId: z.string().min(1).max(128), stateRevision: z.number().int().nonnegative() }).strict().optional(),
    attribution: attributionSchema.optional(),
  })
  .strict();

const assistantTextPayload = z
  .object({
    content: z.string(),
  })
  .strict();

export type TurnEventKind =
  | "admission"
  | "assistant_tools"
  | "tool_result"
  | "assistant_text"
  | "model_fallback"
  | "backend_notice"
  | "finalization"
  | "stage";

export type TurnEventRecord = {
  id: string;
  threadId: string;
  messageId: string;
  turnId: string;
  seq: number;
  kind: TurnEventKind;
  payload: unknown;
  attribution?: WorkflowAttribution;
};

type StoredEvent = {
  seq: number;
  kind: TurnEventKind;
  payload: unknown;
  createdAt?: number;
  attribution?: WorkflowAttribution;
};

type EventRow = {
  seq: number;
  kind: string;
  payload_json: string;
  created_at: number;
  attribution_json: string | null;
};

export function recordTurnEvent(
  database: DatabaseSync,
  event: TurnEventRecord,
): void {
  const payload = parsePayload(event.kind, event.payload);
  database
    .prepare(
      `INSERT INTO turn_events
        (id, thread_id, message_id, turn_id, seq, kind, payload_json, created_at, attribution_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .run(
      event.id,
      event.threadId,
      event.messageId,
      event.turnId,
      event.seq,
      event.kind,
      JSON.stringify(payload),
      Date.now(),
      event.attribution
        ? JSON.stringify(attributionSchema.parse(event.attribution))
        : null,
    );
}

export function loadTurnEvents(
  database: DatabaseSync,
  messageId: string,
): StoredEvent[] {
  const rows = database
    .prepare(
      `SELECT seq, kind, payload_json, created_at, attribution_json
       FROM turn_events WHERE message_id = ? AND kind NOT IN ('model_exchange','exchange_trace') ORDER BY seq ASC`,
    )
    .all(messageId) as EventRow[];
  const events: StoredEvent[] = [];
  for (const row of rows) {
    if (!isKind(row.kind)) continue;
    const parsed = safePayload(row.kind, JSON.parse(row.payload_json));
    if (!parsed) continue;
    const attribution = row.attribution_json
      ? attributionSchema.safeParse(JSON.parse(row.attribution_json))
      : undefined;
    events.push({
      seq: row.seq,
      kind: row.kind,
      payload: parsed,
      createdAt: row.created_at,
      ...(attribution?.success ? { attribution: attribution.data } : {}),
    });
  }
  return events;
}

function eventsToContext(events: readonly StoredEvent[]): ContextMessage[] {
  const messages: ContextMessage[] = [];
  const latestResult = new Map<string, number>();
  events.forEach((event, index) => {
    if (event.kind === "tool_result") {
      const payload = toolResultPayload.parse(event.payload);
      if (payload.toolCallId) latestResult.set(payload.toolCallId, index);
    }
  });
  for (const [index, event] of events.entries()) {
    if (
      event.kind === "model_fallback" ||
      event.kind === "backend_notice" ||
      event.kind === "admission" ||
      event.kind === "finalization" ||
      event.kind === "stage"
    )
      continue;
    if (event.kind === "assistant_tools") {
      const payload = assistantToolsPayload.parse(event.payload);
      messages.push({
        role: "assistant",
        content: payload.content,
        toolCalls: payload.toolCalls,
      });
      continue;
    }
    if (event.kind === "tool_result") {
      const payload = toolResultPayload.parse(event.payload);
      if (payload.toolCallId && latestResult.get(payload.toolCallId) !== index) continue;
      messages.push({
        role: "tool",
        toolName: payload.toolName,
        content: payload.content,
      });
      continue;
    }
    const payload = assistantTextPayload.parse(event.payload);
    if (!payload.content) continue;
    messages.push({ role: "assistant", content: payload.content });
  }
  return messages;
}

export function expandHistoryWithTurnEvents(
  database: DatabaseSync,
  messages: readonly ChatMessage[],
): ContextMessage[] {
  const expanded: ContextMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !message.id) {
      expanded.push({ role: message.role, content: message.content });
      continue;
    }
    const events = loadTurnEvents(database, message.id);
    if (events.length === 0) {
      expanded.push({ role: "assistant", content: message.content });
      continue;
    }
    expanded.push(...eventsToContext(events));
  }
  return expanded;
}

function isKind(value: string): value is TurnEventKind {
  return (
    value === "admission" ||
    value === "assistant_tools" ||
    value === "tool_result" ||
    value === "assistant_text" ||
    value === "model_fallback" ||
    value === "backend_notice" ||
    value === "finalization" ||
    value === "stage"
  );
}

const fallbackSchema = z.object({ family: z.string().trim().min(1).max(32) });
const recordedStageSchema = z.union([stageEventSchema, routingStageSchema]);
function parsePayload(kind: TurnEventKind, payload: unknown): unknown {
  if (kind === "model_fallback") return fallbackSchema.parse(payload);
  if (kind === "admission") return turnEnvelopeSchema.parse(payload);
  if (kind === "stage") return recordedStageSchema.parse(payload);
  if (kind === "finalization") return finalizationSchema.parse(payload);
  if (kind === "backend_notice") return backendNoticeSchema.parse(payload);
  if (kind === "assistant_tools") return assistantToolsPayload.parse(payload);
  if (kind === "tool_result") return toolResultPayload.parse(payload);
  return assistantTextPayload.parse(payload);
}

function safePayload(kind: TurnEventKind, payload: unknown): unknown {
  const schema =
    kind === "model_fallback" ? fallbackSchema :
    kind === "admission"
      ? turnEnvelopeSchema
      : kind === "stage"
      ? recordedStageSchema
      : kind === "finalization"
        ? finalizationSchema
        : kind === "backend_notice"
          ? backendNoticeSchema
          : kind === "assistant_tools"
            ? assistantToolsPayload
            : kind === "tool_result"
              ? toolResultPayload
              : assistantTextPayload;
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : undefined;
}

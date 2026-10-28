import type { DatabaseSync } from "node:sqlite";
import { actionResultSchema, type ActionResult } from "../../shared/action-contract";
import type { ChatToolCall } from "../../shared/chat-ipc";
import { emptyChatProjection, projectChatEvent, visibleProjection } from "../../shared/chat-projection";
import { evaluateRecordedParts, type RecordedPart } from "../../shared/execution-trace";
import { loadTurnEvents, recordTurnEvent } from "../db/turn-events";
import type { Finalization } from "./controller";
import { turnEnvelopeSchema } from "./turn-envelope";
import { liveById } from "./turn-session";

/** Reconstruct observations only. The controller remains the sole owner that saves final replies. */
export function interruptedFinalizations(database: DatabaseSync): Finalization[] {
  const rows = database
    .prepare(
      `
    SELECT thread_id,message_id,turn_id,payload_json FROM turn_events AS admission
    WHERE kind='admission' AND NOT EXISTS (
      SELECT 1 FROM turn_events AS final WHERE final.turn_id=admission.turn_id AND final.kind='finalization'
    ) ORDER BY created_at LIMIT 100
  `,
    )
    .all();
  const recovered: Finalization[] = [];
  for (const row of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const parsed = turnEnvelopeSchema.safeParse(raw);
    if (!parsed.success) continue;
    const envelope = parsed.data;
    if (envelope.threadId !== row.thread_id || envelope.assistantMessageId !== row.message_id || envelope.turnId !== row.turn_id) continue;
    if (liveById(envelope.turnId)) continue;
    const user = database.prepare("SELECT thread_id,role FROM messages WHERE id=?").get(envelope.userMessageId);
    if (!user || user.thread_id !== envelope.threadId || user.role !== "user") continue;
    const calls = new Map<string, ChatToolCall>();
    let projection = emptyChatProjection();
    for (const event of loadTurnEvents(database, envelope.assistantMessageId)) {
      if (event.kind === "assistant_tools") {
        const payload = event.payload as { content: string; toolCalls: ChatToolCall[] };
        for (const call of payload.toolCalls) calls.set(call.id, call);
        projection = projectChatEvent(projection, { type: "tools", content: payload.content, calls: payload.toolCalls });
      } else if (event.kind === "tool_result") {
        const payload = event.payload as { content: string; toolCallId?: string; toolName: string };
        const call = payload.toolCallId
          ? calls.get(payload.toolCallId)
          : [...calls.values()].findLast((item) => item.name === payload.toolName);
        if (!call) continue;
        let rawResult: unknown;
        try {
          rawResult = JSON.parse(payload.content);
        } catch {
          continue;
        }
        const result = actionResultSchema.safeParse(rawResult);
        if (!result.success) continue;
        const observed =
          result.data.status === "requires_confirmation"
            ? { ...result.data, detail: JSON.stringify({ threadId: envelope.threadId }) }
            : result.data;
        projection = projectChatEvent(projection, {
          type: "tool_result",
          toolCallId: call.id,
          name: call.name,
          args: call.arguments,
          result: observed,
        });
      }
    }
    projection = projectChatEvent(projection, {
      type: "delta",
      text: "This turn was interrupted when Verbo restarted. Completed work remains in the receipts. Review any pending operation below, then continue the workflow when ready.",
    });
    // Recovery has produced a saved reply, not a live worker. Unknown elapsed work is never invented.
    projection = projectChatEvent(
      { ...projection, clock: { turnId: envelope.turnId, assumeReady: true, stop: "paused" } },
      { type: "turn_status", stop: "paused" },
    );
    recovered.push({ envelope, content: visibleProjection(projection), stop: "paused", state: "pending" });
  }
  return recovered;
}

/** Persist a human decision on a recovered card; a vanished in-memory waiter must not lose its result. */
export function settleRecoveredApprovalProjection(
  database: DatabaseSync,
  operationId: string,
  threadId: string,
  result: ActionResult,
): void {
  const rows = database
    .prepare("SELECT id,content_json FROM messages WHERE thread_id=? AND role='assistant' AND instr(content_json,?)>0")
    .all(threadId, operationId);
  for (const row of rows) {
    const message = JSON.parse(String(row.content_json)) as { content?: unknown[] };
    if (!Array.isArray(message.content)) continue;
    let changed = false;
    let content = message.content.map((part: unknown) => {
      if (!part || typeof part !== "object" || !("type" in part) || part.type !== "tool-call") return part;
      const tool = part as { result?: ActionResult; toolCallId?: string; toolName?: string };
      if (tool.result?.operationId !== operationId || tool.result.status !== "requires_confirmation") return part;
      changed = true;
      return { ...tool, result: { ...result, detail: result.detail ?? JSON.stringify({ threadId }) } };
    });
    if (!changed) continue;
    const turn = database
      .prepare("SELECT turn_id FROM turn_events WHERE thread_id=? AND message_id=? ORDER BY seq DESC LIMIT 1")
      .get(threadId, String(row.id));
    content = content.filter((part) => !(part && typeof part === "object" && "name" in part && part.name === "execution-trace"));
    const turnId = String(turn?.turn_id ?? row.id);
    content.push({
      type: "data",
      name: "execution-trace",
      data: evaluateRecordedParts({
        turnId,
        parts: content as RecordedPart[],
        clock: { turnId, assumeReady: true, stop: "paused" },
      }),
    });
    database.exec("BEGIN IMMEDIATE");
    try {
      database
        .prepare("UPDATE messages SET content_json=? WHERE id=? AND thread_id=?")
        .run(JSON.stringify({ ...message, content }), row.id, threadId);
      database
        .prepare(
          "UPDATE turn_events SET payload_json=json_set(payload_json,'$.content',json(?)) WHERE thread_id=? AND message_id=? AND kind='finalization'",
        )
        .run(JSON.stringify(content), threadId, row.id);
      if (turn) {
        const seq =
          Number(database.prepare("SELECT MAX(seq) AS seq FROM turn_events WHERE turn_id=? AND seq<2000000").get(turn.turn_id)?.seq ?? 0) +
          1;
        const part = content.find(
          (item) =>
            item && typeof item === "object" && "result" in item && (item.result as ActionResult | undefined)?.operationId === operationId,
        ) as { toolCallId?: string; toolName?: string } | undefined;
        recordTurnEvent(database, {
          id: `${String(turn.turn_id)}:approval-settled:${operationId}`,
          threadId,
          messageId: String(row.id),
          turnId: String(turn.turn_id),
          seq,
          kind: "tool_result",
          payload: { toolName: part?.toolName ?? "actions.invoke", toolCallId: part?.toolCallId, content: JSON.stringify(result) },
        });
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}

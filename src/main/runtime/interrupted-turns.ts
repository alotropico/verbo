import type { DatabaseSync } from "node:sqlite";
import { actionResultSchema, type ActionResult } from "../../shared/action-contract";
import type { ChatToolCall } from "../../shared/chat-ipc";
import { emptyChatProjection, projectChatEvent, visibleProjection } from "../../shared/chat-projection";
import { evaluateRecordedParts, type RecordedPart } from "../../shared/execution-trace";
import { loadTurnEvents, recordTurnEvent } from "../db/turn-events";
import type { Finalization } from "./controller";
import { turnEnvelopeSchema, type TurnEnvelope } from "./turn-envelope";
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
      { ...projection, clock: { turnId: envelope.turnId, assumeReady: true, stop: "paused", interrupted: true, replyProducer: "controller" } },
      { type: "turn_status", stop: "paused" },
    );
    recovered.push({ envelope, content: visibleProjection(projection), stop: "paused", state: "pending" });
  }
  return recovered;
}

/**
 * §10.2: a model exchange still `running` for a recovered turn was cut off by the restart. Mark it `incomplete`
 * so the inspector does not show a live call that will never settle. Returns the number of rows closed.
 */
export function closeInterruptedExchanges(database: DatabaseSync, turnId: string): number {
  return Number(
    database
      .prepare(
        `UPDATE turn_events SET payload_json=json_set(payload_json,'$.status','incomplete')
         WHERE turn_id=? AND kind='model_exchange' AND json_extract(payload_json,'$.status')='running'`,
      )
      .run(turnId).changes,
  );
}

/** Persist a human decision on a recovered card; a vanished in-memory waiter must not lose its result. */
export function settleRecoveredApprovalProjection(
  database: DatabaseSync,
  operationId: string,
  threadId: string,
  result: ActionResult,
): void {
  if (result.operationId !== operationId) return;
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
    const finalization = database.prepare(
      "SELECT payload_json FROM turn_events WHERE thread_id=? AND message_id=? AND kind='finalization' ORDER BY seq DESC LIMIT 1",
    ).get(threadId, String(row.id));
    const final = finalization ? JSON.parse(String(finalization.payload_json)) as Finalization : undefined;
    const interrupted = Boolean(database.prepare(
      "SELECT 1 FROM turn_events WHERE id=? AND thread_id=? AND message_id=? AND kind='finalization'",
    ).get(`${turnId}:interrupted`, threadId, String(row.id)));
    content.push({
      type: "data",
      name: "execution-trace",
      data: evaluateRecordedParts({
        turnId,
        parts: content as RecordedPart[],
        // A vanished waiter can also belong to a cancelled turn. Only durable
        // restart recovery warrants the interruption marker and restart wording.
        clock: { turnId, assumeReady: true, stop: final?.stop ?? "paused", interrupted, replyProducer: "controller" },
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

/** Read the durable handoff after projection, including a crash before queue release.
 * Only a matching interrupted row and saved recovered reply with fully settled observations qualify.
 */
export function settledRecoveredApprovalTurns(database: DatabaseSync): TurnEnvelope[] {
  const rows = database.prepare(`
    SELECT final.payload_json,final.turn_id,final.thread_id,final.message_id,queue.id AS queue_id,
      settled.payload_json AS settlement_json,settled.id AS settlement_id
    FROM turn_events AS final
    JOIN queued_turns AS queue ON queue.turn_id=final.turn_id AND queue.thread_id=final.thread_id
      AND queue.status='interrupted' AND queue.released=0
    JOIN turn_events AS settled ON settled.turn_id=final.turn_id AND settled.thread_id=final.thread_id
      AND settled.message_id=final.message_id AND settled.kind='tool_result'
      AND instr(settled.id,final.turn_id || ':approval-settled:')=1
    WHERE final.kind='finalization' AND json_extract(final.payload_json,'$.state')='saved'
      AND json_extract(final.payload_json,'$.stop')='paused'
    ORDER BY final.created_at LIMIT 100
  `).all();
  const turns = new Map<string, TurnEnvelope>();
  const terminal = (result: ActionResult): boolean =>
    ["success", "denied", "cancelled"].includes(result.status) &&
    !["effect_uncertain", "receipt_failed", "needs_review", "needs_reconciliation"].includes(result.code ?? "");
  for (const row of rows) {
    try {
      const final = JSON.parse(String(row.payload_json)) as Partial<Finalization>;
      const parsed = turnEnvelopeSchema.safeParse(final.envelope);
      if (!parsed.success || !Array.isArray(final.content)) continue;
      const envelope = parsed.data;
      if (envelope.queueItemId !== row.queue_id || envelope.threadId !== row.thread_id ||
        envelope.turnId !== row.turn_id || envelope.assistantMessageId !== row.message_id) continue;
      const settlement = JSON.parse(String(row.settlement_json)) as { content?: string; toolCallId?: string };
      const result = actionResultSchema.safeParse(JSON.parse(settlement.content ?? "null"));
      if (!result.success || !terminal(result.data) || !result.data.operationId ||
        row.settlement_id !== `${envelope.turnId}:approval-settled:${result.data.operationId}`) continue;
      let matched = false;
      const settled = final.content.every((part: unknown) => {
        if (!part || typeof part !== "object" || !("type" in part) || part.type !== "tool-call") return true;
        const tool = part as { result?: unknown; toolCallId?: string };
        const observed = actionResultSchema.safeParse(tool.result);
        if (!observed.success || !terminal(observed.data)) return false;
        if (observed.data.operationId === result.data.operationId && tool.toolCallId === settlement.toolCallId &&
          observed.data.status === result.data.status && observed.data.action === result.data.action &&
          observed.data.receiptId === result.data.receiptId) matched = true;
        return true;
      });
      if (settled && matched) turns.set(envelope.turnId, envelope);
    } catch {
      // Missing or inconsistent evidence never releases interrupted work.
    }
  }
  return [...turns.values()];
}

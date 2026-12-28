import { randomUUID } from "crypto";
import { getDatabase } from "../db/database";
import {
  appendStoredMessage,
  loadThreadHistory,
  type ThreadHistory,
} from "../db/history";
import type { RemoteThreadMetadata } from "../../shared/storage-ipc";
import {
  evaluateRecordedParts,
  type RecordedPart,
} from "../../shared/execution-trace";
import type { ActionResult } from "../../shared/action-contract";
import { LEGACY_MODEL_LABELS } from "../../shared/models";
import { chatPlaceholderTitle } from "../../shared/thread-title";

export type StoredMessageRow = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  role: string;
  content_json: string;
  status: string;
  created_at: number;
};

function now(): number {
  return Date.now();
}

type ThreadMetaRow = {
  id: string;
  title: string;
  status: string;
  last_message_at: number | null;
  message_count: number;
  last_reply: string | null;
  fallback_family: string | null;
};

// Keep transcript text in main. A later successful answer clears a warning,
// whereas a fallback remains part of the thread's provenance.
function lastReply(raw: string | null): RemoteThreadMetadata["replyStatus"] {
  if (!raw) return undefined;
  try {
    const { status, message } = JSON.parse(raw);
    return classifyReply(status, message?.content);
  } catch { return "warning"; }
}

export function classifyReply(status: string, parts: unknown): "warning" | "error" | "success" {
  let warning = false;
  try {
    if (status === "error" || status === "failed") return "error";
    warning = status === "cancelled" || status === "interrupted";
    for (const part of Array.isArray(parts) ? parts : []) {
      if (part?.type === "error" || (part?.name === "finalization" && part?.data?.state === "failed")) return "error";
      const data = part?.data;
      const issues = part?.name === "execution-trace"
        ? [...(data?.incidents ?? []), ...(data?.nodes ?? [])]
        : part?.name === "backend-notice" ? [data] : [];
      for (const issue of issues) {
        if (issue?.severity === "error") return "error";
        if (issue?.severity === "warning" || issue?.providerIssues?.length) warning = true;
      }
    }
  } catch { return "warning"; }
  return warning ? "warning" : "success";
}

export function sentHistory(): string[] {
  const rows = getDatabase().prepare(`
    SELECT m.content_json FROM messages m JOIN threads t ON t.id=m.thread_id
    WHERE m.role='user' AND t.status='regular'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 200
  `).all() as { content_json: string }[];
  return rows.flatMap(({ content_json }) => {
    try {
      const { content } = JSON.parse(content_json);
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.flatMap((p) => p?.type === "text" && typeof p.text === "string" ? [p.text] : []).join("\n")
        : "";
      return text.trim() ? [text] : [];
    } catch { return []; }
  });
}

const THREAD_META_COLUMNS = `
  t.id,
  t.title,
  t.status,
  (
    SELECT MAX(created_at) FROM messages
    WHERE thread_id = t.id AND role IN ('user', 'assistant')
  ) AS last_message_at,
  (
    SELECT COUNT(*) FROM messages
    WHERE thread_id = t.id AND role IN ('user', 'assistant')
  ) AS message_count,
  (
    SELECT json_object('status', m.status, 'message', json(CASE WHEN json_valid(m.content_json) THEN m.content_json ELSE 'null' END))
    FROM messages m WHERE m.thread_id=t.id AND m.role='assistant'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
  ) AS last_reply,
  (
    SELECT family FROM (
      SELECT CASE e.kind
        WHEN 'model_fallback' THEN json_extract(e.payload_json,'$.family')
        WHEN 'model_exchange' THEN coalesce(json_extract(e.payload_json,'$.remoteFamily'), :solFamily)
        ELSE coalesce(json_extract(e.payload_json,'$.payload.family'), :grokFamily) END AS family,
        m.created_at AS replied_at, m.rowid AS reply_order, e.created_at AS event_at, e.seq AS sequence
      FROM messages m JOIN turn_events e ON e.message_id=m.id AND e.thread_id=m.thread_id
      WHERE m.thread_id=t.id AND m.role='assistant' AND (
        e.kind='model_fallback' OR (e.kind='model_exchange'
          AND (instr(e.payload_json,'"remoteFamily"')>0 OR instr(e.payload_json,'"coding"')>0)
          AND json_valid(e.payload_json) AND (
            json_type(e.payload_json,'$.remoteFamily')='text'
            OR (json_extract(e.payload_json,'$.agent.purpose')='coding'
              AND json_extract(e.payload_json,'$.effectiveSettings.model') GLOB :solPattern)))
        OR (e.kind='exchange_trace' AND instr(e.payload_json,'"grok_fallback"')>0
          AND json_valid(e.payload_json) AND json_extract(e.payload_json,'$.kind')='controller_decision'
          AND json_extract(e.payload_json,'$.payload.type')='grok_fallback'))
      UNION ALL
      SELECT u.family, m.created_at, m.rowid, -1, u.rowid
      FROM thread_token_usage u JOIN messages m ON m.id=u.message_id AND m.thread_id=u.thread_id
      WHERE u.thread_id=t.id AND u.family IS NOT NULL AND m.role='assistant'
    )
    ORDER BY replied_at DESC,reply_order DESC,event_at DESC,sequence DESC LIMIT 1
  ) AS fallback_family
`;

function threadMetadata(row: ThreadMetaRow): RemoteThreadMetadata {
  return {
    status: row.status === "archived" ? "archived" : "regular",
    remoteId: row.id,
    externalId: row.id,
    title: row.title,
    messageCount: Number(row.message_count),
    replyStatus: lastReply(row.last_reply),
    ...(row.fallback_family ? { fallbackFamily: row.fallback_family } : {}),
    ...(row.last_message_at == null
      ? {}
      : { lastMessageAt: Number(row.last_message_at) }),
  };
}

export function listThreads(): RemoteThreadMetadata[] {
  const rows = getDatabase()
    .prepare(
      `SELECT ${THREAD_META_COLUMNS}
       FROM threads t
       WHERE t.status != 'deleted'
       ORDER BY t.updated_at DESC`,
    )
    .all(LEGACY_MODEL_LABELS) as ThreadMetaRow[];
  return rows.map(threadMetadata);
}

export function initializeThread(localId: string): {
  remoteId: string;
  externalId: string;
} {
  const db = getDatabase();
  const id = localId || randomUUID();
  const title = chatPlaceholderTitle(id);
  const ts = now();
  db.prepare(
    `INSERT INTO threads (id, title, status, created_at, updated_at)
     VALUES (?, ?, 'regular', ?, ?)
     ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
  ).run(id, title, ts, ts);
  return { remoteId: id, externalId: id };
}

export function renameThread(remoteId: string, title: string): void {
  getDatabase()
    .prepare(`UPDATE threads SET title = ?, updated_at = ? WHERE id = ?`)
    .run(title, now(), remoteId);
}

export function archiveThread(remoteId: string): void {
  getDatabase()
    .prepare(
      `UPDATE threads SET status = 'archived', updated_at = ? WHERE id = ?`,
    )
    .run(now(), remoteId);
}

export function unarchiveThread(remoteId: string): void {
  getDatabase()
    .prepare(
      `UPDATE threads SET status = 'regular', updated_at = ? WHERE id = ?`,
    )
    .run(now(), remoteId);
}

export function deleteThread(remoteId: string): void {
  const db = getDatabase();
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM messages WHERE thread_id = ?`).run(remoteId);
    db.prepare(`DELETE FROM threads WHERE id = ?`).run(remoteId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function fetchThread(remoteId: string): RemoteThreadMetadata {
  const row = getDatabase()
    .prepare(
      `SELECT ${THREAD_META_COLUMNS}
       FROM threads t
       WHERE t.id = ?`,
    )
    .get(LEGACY_MODEL_LABELS, remoteId) as ThreadMetaRow | undefined;
  if (!row) {
    throw new Error("Thread not found");
  }
  return threadMetadata(row);
}

export function loadMessageRows(threadId: string): StoredMessageRow[] {
  return getDatabase()
    .prepare(
      `SELECT id, thread_id, parent_id, role, content_json, status, created_at
       FROM messages WHERE thread_id = ? ORDER BY created_at ASC`,
    )
    .all(threadId) as StoredMessageRow[];
}

function withLegacyTrace(history: ThreadHistory): ThreadHistory {
  return {
    ...history,
    messages: history.messages.map((item) => {
      const content = item.message.content;
      if (item.message.role !== "assistant" || !Array.isArray(content))
        return item;
      if (
        content.some(
          (part) =>
            part &&
            typeof part === "object" &&
            "name" in part &&
            part.name === "execution-trace",
        )
      )
        return item;
      const trace = evaluateRecordedParts({
        turnId: item.message.id ?? "legacy",
        parts: content.flatMap((part): RecordedPart[] => {
          if (!part || typeof part !== "object") return [];
          if (
            "type" in part &&
            part.type === "tool-call" &&
            "toolCallId" in part
          )
            return [
              {
                type: "tool-call" as const,
                toolCallId: String(part.toolCallId),
                toolName: "toolName" in part ? String(part.toolName) : "tool",
                ...("result" in part && part.result
                  ? { result: part.result as ActionResult }
                  : {}),
              },
            ];
          if ("type" in part && part.type === "data" && "name" in part)
            return [
              {
                type: "data" as const,
                name: String(part.name),
                data: "data" in part ? part.data : undefined,
              },
            ];
          if ("type" in part && part.type === "text" && "text" in part)
            return [{ type: "text" as const, text: String(part.text) }];
          return [];
        }),
        clock: { assumeReady: true },
      });
      return {
        ...item,
        message: {
          ...item.message,
          content: [
            ...content,
            { type: "data", name: "execution-trace", data: trace },
          ],
        },
      };
    }),
  };
}

export function loadHistory(threadId: string): ThreadHistory {
  return withLegacyTrace(loadThreadHistory(getDatabase(), threadId));
}

export function appendMessage(
  threadId: string,
  parentId: string | undefined,
  message: unknown,
  status = "complete",
): string {
  return appendStoredMessage(
    getDatabase(),
    threadId,
    parentId,
    message,
    status,
  );
}

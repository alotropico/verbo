import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { DIAGNOSTIC_DEFAULTS, diagnosticCapturePolicy, type DiagnosticSettings } from "../../shared/diagnostic-settings";
import { redactDiagnostics } from "../../shared/diagnostic-redaction";
import type { ExchangeTrace, ModelExchange } from "../../shared/model-exchange";

const kinds = "kind IN ('model_exchange','exchange_trace')";
export type DiagnosticWritePolicy = { settings: DiagnosticSettings; protectedTurnIds?: readonly string[] };
type DiagnosticTurn = { turn_id: string; oldest: number; newest: number; bytes: number };
const indexed = new WeakSet<DatabaseSync>();
const cleanupListeners = new Set<(database: DatabaseSync) => void>();
export function subscribeDiagnosticCleanup(listener: (database: DatabaseSync) => void): () => void {
  cleanupListeners.add(listener);
  return () => {
    cleanupListeners.delete(listener);
  };
}
/** Connection-local accounting avoids rereading retained payloads for every captured event.
 * TEMP triggers also track recovery updates and conversation FK cascades; no app schema migration. */
function ensureAccounting(database: DatabaseSync): void {
  if (indexed.has(database) && database.prepare("SELECT 1 FROM temp.sqlite_master WHERE type='table' AND name='diagnostic_sizes'").get())
    return;
  database.exec(`CREATE TEMP TABLE diagnostic_sizes(id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, created_at INTEGER NOT NULL, bytes INTEGER NOT NULL);
    CREATE INDEX temp.diagnostic_sizes_turn ON diagnostic_sizes(turn_id,created_at);
    INSERT INTO diagnostic_sizes SELECT id,turn_id,created_at,length(CAST(payload_json AS BLOB)) FROM main.turn_events WHERE ${kinds};
    CREATE TEMP TRIGGER diagnostic_sizes_insert AFTER INSERT ON main.turn_events WHEN NEW.kind IN ('model_exchange','exchange_trace') BEGIN
      INSERT OR REPLACE INTO diagnostic_sizes VALUES(NEW.id,NEW.turn_id,NEW.created_at,length(CAST(NEW.payload_json AS BLOB))); END;
    CREATE TEMP TRIGGER diagnostic_sizes_update AFTER UPDATE ON main.turn_events WHEN OLD.kind IN ('model_exchange','exchange_trace') OR NEW.kind IN ('model_exchange','exchange_trace') BEGIN
      DELETE FROM diagnostic_sizes WHERE id=OLD.id;
      INSERT OR REPLACE INTO diagnostic_sizes SELECT NEW.id,NEW.turn_id,NEW.created_at,length(CAST(NEW.payload_json AS BLOB)) WHERE NEW.kind IN ('model_exchange','exchange_trace'); END;
    CREATE TEMP TRIGGER diagnostic_sizes_delete AFTER DELETE ON main.turn_events WHEN OLD.kind IN ('model_exchange','exchange_trace') BEGIN
      DELETE FROM diagnostic_sizes WHERE id=OLD.id; END;`);
  indexed.add(database);
}
function diagnosticTurns(database: DatabaseSync): DiagnosticTurn[] {
  ensureAccounting(database);
  return database
    .prepare(
      `SELECT turn_id, MIN(created_at) oldest, MAX(created_at) newest,
    SUM(bytes) bytes FROM temp.diagnostic_sizes GROUP BY turn_id ORDER BY oldest,turn_id`,
    )
    .all() as DiagnosticTurn[];
}
export function diagnosticUsage(database: DatabaseSync): { payloadBytes: number; diagnosticTurns: number } {
  const turns = diagnosticTurns(database);
  return { payloadBytes: turns.reduce((sum, turn) => sum + turn.bytes, 0), diagnosticTurns: turns.length };
}

/** Only optional diagnostic rows are removed. Core events, chat, compact stories and Alo are untouched. */
export function sweepDiagnostics(
  database: DatabaseSync,
  options: {
    settings?: DiagnosticSettings;
    protectedTurnIds?: readonly string[];
    now?: number;
    clear?: boolean;
    reserveBytes?: number;
  } = {},
): { deletedRows: number; payloadBytes: number; protectedTurns: number } {
  const settings = options.settings ?? DIAGNOSTIC_DEFAULTS;
  const protectedIds = new Set(options.protectedTurnIds);
  const turns = diagnosticTurns(database);
  let bytes = turns.reduce((sum, turn) => sum + turn.bytes, 0);
  const protectedTurns = turns.filter((turn) => protectedIds.has(turn.turn_id));
  const reserve = options.reserveBytes ?? 0;
  // An impossible reservation must leave history available for the compact retry.
  const protectedBytes = protectedTurns.reduce((sum, turn) => sum + turn.bytes, 0);
  if (options.reserveBytes !== undefined && protectedBytes + reserve > settings.maxBytes) {
    return { deletedRows: 0, payloadBytes: bytes, protectedTurns: protectedTurns.length };
  }

  const cutoff = (options.now ?? Date.now()) - settings.retentionDays * 86_400_000;
  const removable = turns.filter((turn) => !protectedIds.has(turn.turn_id));
  const remove = database.prepare(`DELETE FROM turn_events WHERE ${kinds} AND turn_id=?`);
  let deletedRows = 0;
  const evict = (turn: DiagnosticTurn): void => {
    deletedRows += Number(remove.run(turn.turn_id).changes);
    bytes -= turn.bytes;
  };
  // A long-running turn can start earlier than another turn that has already expired.
  for (const turn of removable) {
    if (options.clear || turn.newest < cutoff) evict(turn);
  }
  if (!options.clear) {
    for (const turn of removable) {
      if (bytes + reserve <= settings.maxBytes) break;
      if (turn.newest >= cutoff) evict(turn);
    }
  }
  if (deletedRows)
    for (const listener of cleanupListeners) {
      try {
        listener(database);
      } catch {
        /* Optional UI notification cannot fail cleanup. */
      }
    }
  return { deletedRows, payloadBytes: bytes, protectedTurns: protectedTurns.length };
}

export function writeDiagnostic(
  database: DatabaseSync,
  identity: { threadId: string; assistantMessageId: string; turnId: string },
  kind: "model_exchange" | "exchange_trace",
  record: ModelExchange | ExchangeTrace,
  policy: DiagnosticWritePolicy = { settings: DIAGNOSTIC_DEFAULTS },
): void {
  const capturePolicy = diagnosticCapturePolicy(policy.settings);
  let stored = { ...(capturePolicy === "exact" ? record : redactDiagnostics(record)), capturePolicy };
  const id = `${kind === "model_exchange" ? "model-exchange" : "exchange-trace"}:${record.id}`;
  ensureAccounting(database);
  const oldBytes = Number(database.prepare("SELECT bytes FROM temp.diagnostic_sizes WHERE id=?").get(id)?.bytes ?? 0);
  const reserve = (json: string): boolean => {
    const swept = sweepDiagnostics(database, {
      settings: policy.settings,
      protectedTurnIds: [...(policy.protectedTurnIds ?? []), identity.turnId],
      reserveBytes: Buffer.byteLength(json) - oldBytes,
    });
    return swept.payloadBytes + Buffer.byteLength(json) - oldBytes <= policy.settings.maxBytes;
  };
  let json = JSON.stringify(stored);
  if (!reserve(json)) {
    stored =
      "request" in stored
        ? { ...stored, capture: "omitted-limit", request: null, response: [] }
        : { ...stored, capture: "omitted-limit", payload: null };
    json = JSON.stringify(stored);
    if (!reserve(json)) throw new Error("Diagnostic storage is full while active runs are protected.");
  }
  database
    .prepare(
      `INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json`,
    )
    .run(
      id,
      identity.threadId,
      identity.assistantMessageId,
      identity.turnId,
      "order" in record ? record.order : 0,
      kind,
      json,
      "createdAt" in record ? record.createdAt : record.startedAt,
    );
}

/** Incremental startup reconciliation of pre-policy records, yielding between small batches. */
export async function redactLegacyDiagnostics(database: DatabaseSync): Promise<{ updated: number; invalid: number }> {
  let cursor = "";
  let updated = 0;
  let invalid = 0;
  const update = database.prepare(`UPDATE turn_events SET payload_json=? WHERE id=? AND ${kinds}`);
  for (;;) {
    const rows = database.prepare(`SELECT id,payload_json FROM turn_events WHERE ${kinds} AND id>? ORDER BY id LIMIT 4`).all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = String(row.id);
      try {
        const record = JSON.parse(String(row.payload_json)) as ModelExchange | ExchangeTrace;
        if (!record || typeof record !== "object") {
          invalid += 1;
          continue;
        }
        if (record.capturePolicy) continue;
        update.run(JSON.stringify({ ...redactDiagnostics(record), capturePolicy: "redacted" }), row.id);
        updated += 1;
      } catch {
        invalid += 1;
      }
    }
    await setImmediate();
  }
  // Compact stories are diagnostic projections inside chat messages. Scrub their diagnostic
  // fields without rewriting user prose, tool history, attachments or other message parts.
  cursor = "";
  for (;;) {
    const rows = database
      .prepare("SELECT id,content_json FROM messages WHERE id>? AND content_json LIKE '%\"execution-trace\"%' ORDER BY id LIMIT 4")
      .all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = String(row.id);
      try {
        const parts: unknown = JSON.parse(String(row.content_json));
        if (!Array.isArray(parts)) continue;
        const next = parts.map((part: unknown) =>
          part && typeof part === "object" && "type" in part && part.type === "data" && "name" in part && part.name === "execution-trace"
            ? redactDiagnostics(part)
            : part,
        );
        if (JSON.stringify(next) !== JSON.stringify(parts))
          database.prepare("UPDATE messages SET content_json=? WHERE id=?").run(JSON.stringify(next), row.id);
      } catch {
        invalid += 1;
      }
    }
    await setImmediate();
  }
  return { updated, invalid };
}

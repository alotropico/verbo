import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { DIAGNOSTIC_DEFAULTS, EXACT_CAPTURE_MS } from "../../shared/diagnostic-settings";
import type { ModelExchange } from "../../shared/model-exchange";
import { diagnosticUsage, redactLegacyDiagnostics, sweepDiagnostics, writeDiagnostic } from "./diagnostic-storage";
import { readModelExchanges } from "./model-exchange";

function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migrateDatabase(db, VERBO_MIGRATIONS);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("INSERT INTO threads(id,title,created_at,updated_at) VALUES('chat','Fixture',1,1)");
  db.prepare(
    "INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES('reply','chat','assistant',?,'complete',1)",
  ).run(JSON.stringify([{ type: "data", name: "execution-trace", data: { fixture: "compact story survives" } }]));
  return db;
}
const identity = { threadId: "chat", assistantMessageId: "reply", turnId: "current" };
function exchange(id = "model"): ModelExchange {
  return {
    id,
    startedAt: Date.now(),
    capture: "full",
    status: "completed",
    request: { messages: [{ content: "A private note.", images: ["image-bytes"] }], api_key: "private-key" },
    response: [{ done: true }],
    metrics: undefined,
  };
}
describe("independent diagnostic lifecycle", () => {
  it("stores redacted snapshots by default, labels temporary exact storage, and redacts its standard view", () => {
    const db = fixture();
    try {
      const source = exchange();
      writeDiagnostic(db, identity, "model_exchange", source);
      const saved = String(db.prepare("SELECT payload_json FROM turn_events").get()?.payload_json);
      expect(saved).not.toContain("private-key");
      expect(saved).not.toContain("image-bytes");
      expect(saved).toContain('"capturePolicy":"redacted"');
      expect(source.request?.api_key).toBe("private-key");
      writeDiagnostic(db, identity, "model_exchange", exchange("exact"), {
        settings: { ...DIAGNOSTIC_DEFAULTS, exactCaptureUntil: Date.now() + EXACT_CAPTURE_MS },
      });
      expect(String(db.prepare("SELECT payload_json FROM turn_events WHERE id='model-exchange:exact'").get()?.payload_json)).toContain(
        "private-key",
      );
      const view = readModelExchanges(db, { threadId: "chat", messageId: "reply" });
      expect(view.viewPolicy).toBe("redacted");
      expect(JSON.stringify(view)).not.toContain("private-key");
      expect(view.requests.find((record) => record.id === "exact")?.capturePolicy).toBe("exact");
    } finally {
      db.close();
    }
  });
  it("evicts whole inactive turns by age/UTF-8 payload bytes while retaining active turns, core events and chat", () => {
    const db = fixture();
    try {
      const insert = db.prepare(
        "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'chat','reply',?,0,?,?,?)",
      );
      const now = Date.now();
      insert.run("old", "old", "model_exchange", JSON.stringify({ value: "old" }), now - 8 * 86_400_000);
      insert.run("core", "old", "assistant_text", JSON.stringify({ content: "keep" }), now - 8 * 86_400_000);
      insert.run("large", "large", "exchange_trace", JSON.stringify({ value: "é".repeat(300) }), now - 100);
      insert.run("active", "active", "model_exchange", JSON.stringify({ value: "x".repeat(300) }), now);
      const before = db.prepare("SELECT content_json FROM messages").get()?.content_json;
      const result = sweepDiagnostics(db, { settings: { retentionDays: 7, maxBytes: 650 }, protectedTurnIds: ["active"], now });
      expect(result.deletedRows).toBe(2);
      expect(result.payloadBytes).toBeLessThanOrEqual(650);
      expect(db.prepare("SELECT 1 FROM turn_events WHERE id='core'").get()).toBeTruthy();
      expect(db.prepare("SELECT content_json FROM messages").get()?.content_json).toBe(before);
      sweepDiagnostics(db, { clear: true, protectedTurnIds: ["active"] });
      expect(diagnosticUsage(db).diagnosticTurns).toBe(1);
      sweepDiagnostics(db, { clear: true });
      expect(readModelExchanges(db, { threadId: "chat", messageId: "reply" }).detailsStatus).toBe("expired");
    } finally {
      db.close();
    }
  });
  it("cleans legacy sensitive payloads and keeps conversation deletion cascading to diagnostic rows", async () => {
    const db = fixture();
    try {
      db.prepare(
        "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES('legacy','chat','reply','old',0,'model_exchange',?,?)",
      ).run(JSON.stringify(exchange("legacy")), Date.now());
      expect(await redactLegacyDiagnostics(db)).toEqual({ updated: 1, invalid: 0 });
      expect(String(db.prepare("SELECT payload_json FROM turn_events").get()?.payload_json)).not.toContain("private-key");
      expect(await redactLegacyDiagnostics(db)).toEqual({ updated: 0, invalid: 0 });
      expect(diagnosticUsage(db).diagnosticTurns).toBe(1);
      db.exec("DELETE FROM threads WHERE id='chat'");
      expect(db.prepare("SELECT COUNT(*) n FROM turn_events").get()?.n).toBe(0);
      expect(diagnosticUsage(db).payloadBytes).toBe(0);
    } finally {
      db.close();
    }
  });
  it("omits a new oversized diagnostic payload instead of deleting an active run", () => {
    const db = fixture();
    try {
      const record = { ...exchange(), response: [{ text: "x".repeat(4000) }] };
      writeDiagnostic(db, identity, "model_exchange", record, {
        settings: { retentionDays: 7, maxBytes: 1000 },
        protectedTurnIds: [identity.turnId],
      });
      const saved = JSON.parse(String(db.prepare("SELECT payload_json FROM turn_events").get()?.payload_json));
      expect(saved).toMatchObject({ capture: "omitted-limit", request: null, response: [] });
      expect(diagnosticUsage(db).payloadBytes).toBeLessThanOrEqual(1000);
      expect(record.response[0]?.text).toHaveLength(4000);
    } finally {
      db.close();
    }
  });
  it("keeps other history when an oversized capture fits only in compact form", () => {
    const db = fixture();
    try {
      writeDiagnostic(db, { ...identity, turnId: "older" }, "model_exchange", exchange("keep"));
      writeDiagnostic(db, identity, "model_exchange", { ...exchange(), response: ["x".repeat(4000)] }, {
        settings: { retentionDays: 7, maxBytes: 1000 },
      });
      expect(db.prepare("SELECT 1 FROM turn_events WHERE turn_id='older'").get()).toBeTruthy();
      expect(diagnosticUsage(db).payloadBytes).toBeLessThanOrEqual(1000);
    } finally { db.close(); }
  });

  it("evicts expired turns first when an older turn still has recent activity", () => {
    const db = fixture();
    try {
      const insert = db.prepare("INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'chat','reply',?,0,'exchange_trace','1234567890',?)");
      const now = Date.now();
      const day = 86_400_000;
      insert.run("start", "long", now - 9 * day);
      insert.run("end", "long", now);
      insert.run("expired", "short", now - 8 * day);
      expect(sweepDiagnostics(db, { now, settings: { retentionDays: 7, maxBytes: 20 } })).toMatchObject({ deletedRows: 1, payloadBytes: 20 });
    } finally { db.close(); }
  });

  it("keeps payload accounting exact across replacement, rollback and deletion", () => {
    const db = fixture();
    try {
      writeDiagnostic(db, identity, "model_exchange", exchange());
      writeDiagnostic(db, identity, "model_exchange", { ...exchange(), response: [{ text: "é".repeat(500) }] });
      const actual = (): number =>
        Number(
          db.prepare("SELECT SUM(length(CAST(payload_json AS BLOB))) bytes FROM turn_events WHERE kind='model_exchange'").get()?.bytes ?? 0,
        );
      expect(diagnosticUsage(db).payloadBytes).toBe(actual());
      const before = diagnosticUsage(db).payloadBytes;
      db.exec("BEGIN");
      writeDiagnostic(db, identity, "model_exchange", exchange("rolled-back"));
      db.exec("ROLLBACK");
      expect(diagnosticUsage(db).payloadBytes).toBe(before);
      expect(diagnosticUsage(db).payloadBytes).toBe(actual());
    } finally {
      db.close();
    }
  });
  it("reinitializes connection-local accounting when its first creation was rolled back", () => {
    const db = fixture();
    try {
      db.exec("BEGIN");
      writeDiagnostic(db, identity, "model_exchange", exchange());
      db.exec("ROLLBACK");
      expect(diagnosticUsage(db).payloadBytes).toBe(0);
      writeDiagnostic(db, identity, "model_exchange", exchange());
      expect(diagnosticUsage(db).payloadBytes).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
  it("scrubs legacy compact diagnostic fields while preserving ordinary conversation text", async () => {
    const db = fixture();
    try {
      const parts = [
        { type: "text", text: "A user-facing note stays intact." },
        { type: "data", name: "execution-trace", data: { nodes: [{ argsJson: '{"password":"legacy-secret"}' }], summary: { reads: 1 } } },
      ];
      db.prepare("UPDATE messages SET content_json=? WHERE id='reply'").run(JSON.stringify(parts));
      await redactLegacyDiagnostics(db);
      const saved = JSON.parse(String(db.prepare("SELECT content_json FROM messages WHERE id='reply'").get()?.content_json));
      expect(saved[0]).toEqual(parts[0]);
      expect(saved[1].data.summary).toEqual({ reads: 1 });
      expect(JSON.stringify(saved)).not.toContain("legacy-secret");
    } finally {
      db.close();
    }
  });
});

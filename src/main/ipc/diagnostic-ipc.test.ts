import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { EXACT_CAPTURE_MS, type DiagnosticStatus } from "../../shared/diagnostic-settings";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";

type Handler = (event: IpcMainInvokeEvent, payload?: unknown) => unknown;
const state = vi.hoisted(() => ({ directory: "", database: undefined as DatabaseSync | undefined, handlers: new Map<string, Handler>() }));
vi.mock("electron", () => ({
  app: { getPath: () => state.directory },
  ipcMain: { handle: (name: string, handler: Handler) => state.handlers.set(name, handler) },
}));
vi.mock("../db/database", () => ({ getDatabase: () => state.database! }));
const window = { once: vi.fn(), webContents: { mainFrame: {}, send: vi.fn(), isDestroyed: () => false } };
function invoke(channel: string, input?: unknown, override: Partial<IpcMainInvokeEvent> = {}): DiagnosticStatus {
  return state.handlers.get(channel)!(
    { sender: window.webContents, senderFrame: window.webContents.mainFrame, ...override } as IpcMainInvokeEvent,
    input,
  ) as DiagnosticStatus;
}
beforeEach(async () => {
  vi.resetModules();
  state.handlers.clear();
  state.directory = mkdtempSync(join(tmpdir(), "verbo-diagnostic-ipc-"));
  state.database = new DatabaseSync(":memory:");
  migrateDatabase(state.database, VERBO_MIGRATIONS);
  state.database.exec("INSERT INTO threads(id,title,created_at,updated_at) VALUES('chat','Fixture',1,1)");
  const { registerDiagnosticIpc } = await import("./diagnostic-ipc");
  registerDiagnosticIpc(window as unknown as BrowserWindow);
});
afterEach(() => {
  vi.useRealTimers();
  state.database?.close();
  rmSync(state.directory, { recursive: true, force: true });
});

describe("trusted diagnostic settings and cleanup", () => {
  it("reports status without performing a storage sweep on a presentation poll", () => {
    const db = state.database!;
    db.prepare("INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES('expired','chat','reply','old',0,'model_exchange','{}',1)").run();
    invoke(IPC_CHANNELS.diagnosticsStatus);
    expect(db.prepare("SELECT 1 FROM turn_events WHERE id='expired'").get()).toBeTruthy();
    invoke(IPC_CHANNELS.diagnosticsConfigure, { retentionDays: 1 });
    expect(db.prepare("SELECT 1 FROM turn_events WHERE id='expired'").get()).toBeUndefined();
  });
  it("rejects foreign senders, frames, forged expiry and invalid bounds", () => {
    for (const channel of [IPC_CHANNELS.diagnosticsStatus, IPC_CHANNELS.diagnosticsConfigure, IPC_CHANNELS.diagnosticsClear]) {
      expect(() => invoke(channel, {}, { sender: {} as IpcMainInvokeEvent["sender"] })).toThrow("sender");
      expect(() => invoke(channel, {}, { senderFrame: {} as IpcMainInvokeEvent["senderFrame"] })).toThrow("frame");
    }
    expect(() => invoke(IPC_CHANNELS.diagnosticsConfigure, { exactCaptureUntil: Date.now() + 99999999 })).toThrow();
    expect(() => invoke(IPC_CHANNELS.diagnosticsConfigure, { maxBytes: 0 })).toThrow();
    expect(invoke(IPC_CHANNELS.diagnosticsStatus).capturePolicy).toBe("redacted");
  });
  it("assigns and persists the exact-capture lease in main, expires it, and independently preserves limits", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const exact = invoke(IPC_CHANNELS.diagnosticsConfigure, { exactCapture: true });
    expect(exact.settings.exactCaptureUntil).toBe(now + EXACT_CAPTURE_MS);
    expect(exact.capturePolicy).toBe("exact");
    expect(JSON.parse(readFileSync(join(state.directory, "diagnostics.json"), "utf8"))).toMatchObject({
      retentionDays: 7,
      maxBytes: 500_000_000,
      exactCaptureUntil: now + EXACT_CAPTURE_MS,
    });
    vi.setSystemTime(now + EXACT_CAPTURE_MS);
    expect(invoke(IPC_CHANNELS.diagnosticsStatus).capturePolicy).toBe("redacted");
    expect(invoke(IPC_CHANNELS.diagnosticsConfigure, { retentionDays: 30 }).settings.maxBytes).toBe(500_000_000);
    expect(invoke(IPC_CHANNELS.diagnosticsConfigure, { exactCapture: false }).capturePolicy).toBe("redacted");
  });
  it("manual clear protects active work, disables exact recording and leaves chat/core events intact", async () => {
    const { openLiveTurn, closeLiveTurn } = await import("../runtime/turn-session");
    const db = state.database!;
    const insert = db.prepare(
      "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'chat','reply',?,0,?,'{}',?)",
    );
    insert.run("past", "past", "exchange_trace", Date.now());
    insert.run("active", "active", "model_exchange", Date.now());
    insert.run("core", "past", "assistant_text", Date.now());
    openLiveTurn({
      turnId: "active",
      threadId: "chat",
      assistantMessageId: "reply",
      queueItemId: null,
      operationId: null,
      userText: "Fixture",
      abort: new AbortController(),
    });
    try {
      invoke(IPC_CHANNELS.diagnosticsConfigure, { exactCapture: true });
      const result = invoke(IPC_CHANNELS.diagnosticsClear) as DiagnosticStatus & { deletedRows: number; protectedTurns: number };
      expect(result).toMatchObject({ deletedRows: 1, protectedTurns: 1, capturePolicy: "redacted" });
      expect(window.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.diagnosticsChanged);
      expect(db.prepare("SELECT 1 FROM threads WHERE id='chat'").get()).toBeTruthy();
      expect(db.prepare("SELECT 1 FROM turn_events WHERE id='core'").get()).toBeTruthy();
    } finally {
      closeLiveTurn("active");
    }
  });
});

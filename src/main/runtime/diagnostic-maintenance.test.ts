import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDiagnosticIssue, diagnosticStatus, maintainDiagnostics, startDiagnosticMaintenance } from "./diagnostic-maintenance";

const store = vi.hoisted(() => ({ sweep: vi.fn(), redact: vi.fn(), usage: vi.fn() }));
vi.mock("./diagnostic-storage", () => ({
  sweepDiagnostics: store.sweep,
  redactLegacyDiagnostics: store.redact,
  diagnosticUsage: store.usage,
}));
vi.mock("../services/diagnostic-settings", () => ({ loadDiagnosticSettings: () => ({ retentionDays: 7, maxBytes: 500_000_000 }) }));
const database = {} as DatabaseSync;
beforeEach(() => {
  clearDiagnosticIssue();
  store.sweep.mockReset().mockReturnValue({ deletedRows: 0, payloadBytes: 0, protectedTurns: 0 });
  store.redact.mockReset().mockResolvedValue({ updated: 0, invalid: 0 });
  store.usage.mockReset().mockReturnValue({ payloadBytes: 0, diagnosticTurns: 0 });
});

describe("diagnostic maintenance recovery", () => {
  it("clears a transient cleanup warning when the next cleanup succeeds", async () => {
    store.sweep.mockImplementationOnce(() => {
      throw new Error("temporarily unavailable");
    });
    const stop = startDiagnosticMaintenance(database);
    try {
      expect(diagnosticStatus(database).issue).toContain("cleanup could not finish");
      await Promise.resolve();
      expect(diagnosticStatus(database).issue).toBeUndefined();
    } finally {
      stop();
    }
  });
  it("keeps a legacy-redaction warning across successful cleanup until explicitly cleared", async () => {
    store.redact.mockResolvedValue({ updated: 0, invalid: 1 });
    const stop = startDiagnosticMaintenance(database);
    try {
      await Promise.resolve();
      maintainDiagnostics(database);
      expect(diagnosticStatus(database).issue).toContain("older diagnostic records");
      clearDiagnosticIssue();
      expect(diagnosticStatus(database).issue).toBeUndefined();
    } finally {
      stop();
    }
  });
});

import type { DatabaseSync } from "node:sqlite";
import { diagnosticCapturePolicy, type DiagnosticStatus } from "../../shared/diagnostic-settings";
import { loadDiagnosticSettings } from "../services/diagnostic-settings";
import { diagnosticUsage, redactLegacyDiagnostics, sweepDiagnostics } from "./diagnostic-storage";
import { liveTurnIds } from "./turn-session";

let cleanupIssue: string | undefined;
let legacyIssue: string | undefined;
export function diagnosticStatus(database: DatabaseSync): DiagnosticStatus & { issue?: string } {
  const settings = loadDiagnosticSettings();
  const usage = diagnosticUsage(database);
  const issue = legacyIssue ?? cleanupIssue;
  return {
    settings,
    ...usage,
    capturePolicy: diagnosticCapturePolicy(settings),
    overLimit: usage.payloadBytes > settings.maxBytes,
    ...(issue ? { issue } : {}),
  };
}
export function maintainDiagnostics(database: DatabaseSync, clear = false): ReturnType<typeof sweepDiagnostics> {
  try {
    const result = sweepDiagnostics(database, { settings: loadDiagnosticSettings(), protectedTurnIds: liveTurnIds(), clear });
    cleanupIssue = undefined;
    return result;
  } catch (error) {
    cleanupIssue = "Diagnostic cleanup could not finish. Retry from Settings.";
    throw error;
  }
}
export function startDiagnosticMaintenance(database: DatabaseSync): () => void {
  let stopped = false;
  const sweep = (): void => {
    if (stopped) return;
    try {
      maintainDiagnostics(database);
    } catch {
      /* Retain the observable cleanup issue; user work can continue. */
    }
  };
  sweep();
  void redactLegacyDiagnostics(database)
    .then((result) => {
      if (stopped) return;
      if (result.invalid) legacyIssue = "Some older diagnostic records could not be redacted. Clear saved diagnostics to remove them.";
      sweep();
    })
    .catch(() => {
      if (!stopped) legacyIssue = "Older diagnostics could not be reconciled. Clear saved diagnostics to remove them.";
    });
  const timer = setInterval(sweep, 60 * 60_000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
export function clearDiagnosticIssue(): void {
  cleanupIssue = undefined;
  legacyIssue = undefined;
}

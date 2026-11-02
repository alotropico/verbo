import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import {
  DIAGNOSTIC_DEFAULTS,
  EXACT_CAPTURE_MS,
  diagnosticSettingsPatchSchema,
  diagnosticSettingsSchema,
  type DiagnosticSettings,
} from "../../shared/diagnostic-settings";

let cached: DiagnosticSettings | undefined;
export function loadDiagnosticSettings(): DiagnosticSettings {
  if (!cached) {
    try {
      cached = diagnosticSettingsSchema.parse(JSON.parse(readFileSync(join(app.getPath("userData"), "diagnostics.json"), "utf8")));
    } catch {
      cached = { ...DIAGNOSTIC_DEFAULTS };
    }
  }
  return { ...cached };
}
export function updateDiagnosticSettings(input: unknown, now = Date.now()): DiagnosticSettings {
  const { exactCapture, ...patch } = diagnosticSettingsPatchSchema.parse(input);
  const settings = diagnosticSettingsSchema.parse({
    ...loadDiagnosticSettings(),
    ...patch,
    ...(exactCapture === undefined ? {} : { exactCaptureUntil: exactCapture ? now + EXACT_CAPTURE_MS : 0 }),
  });
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(join(app.getPath("userData"), "diagnostics.json"), JSON.stringify(settings, null, 2), "utf8");
  cached = settings;
  return { ...settings };
}

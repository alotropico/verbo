import { z } from "zod";

export const DIAGNOSTIC_DEFAULTS = { retentionDays: 7, maxBytes: 500_000_000 };
export const EXACT_CAPTURE_MS = 15 * 60_000;
export const diagnosticSettingsSchema = z
  .object({
    retentionDays: z.number().int().min(1).max(365),
    maxBytes: z.number().int().min(1_000_000).max(2_000_000_000),
    exactCaptureUntil: z.number().int().nonnegative().optional(),
  })
  .strict();
export const diagnosticSettingsPatchSchema = diagnosticSettingsSchema
  .omit({ exactCaptureUntil: true })
  .partial()
  .extend({
    exactCapture: z.boolean().optional(),
  })
  .strict();
export type DiagnosticSettings = z.infer<typeof diagnosticSettingsSchema>;
export type DiagnosticSettingsPatch = z.infer<typeof diagnosticSettingsPatchSchema>;
export type DiagnosticStatus = {
  issue?: string;
  settings: DiagnosticSettings;
  capturePolicy: "redacted" | "exact";
  payloadBytes: number;
  diagnosticTurns: number;
  overLimit: boolean;
};
export function diagnosticCapturePolicy(settings: DiagnosticSettings, now = Date.now()): "redacted" | "exact" {
  return settings.exactCaptureUntil !== undefined &&
    settings.exactCaptureUntil > now &&
    settings.exactCaptureUntil <= now + EXACT_CAPTURE_MS
    ? "exact"
    : "redacted";
}

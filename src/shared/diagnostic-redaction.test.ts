import { describe, expect, it } from "vitest";
import { redactDiagnostics } from "./diagnostic-redaction";
import { DIAGNOSTIC_DEFAULTS, EXACT_CAPTURE_MS, diagnosticCapturePolicy, diagnosticSettingsPatchSchema } from "./diagnostic-settings";

describe("diagnostic privacy policy", () => {
  it("redacts nested secrets, JSON strings, bearer tokens, URL credentials and image bytes without mutating execution data", () => {
    const source = {
      authorization: "Bearer private-value",
      request: { messages: [{ content: "prefix api_key=private-key", images: ["base64-private"] }] },
      argsJson: JSON.stringify({ password: "private-password", path: "vault:/notes.md" }),
      error: "https://user:password@example.org/?access_token=private-query",
      promptTokens: 37,
      detail: 'Command failed with {"password":"private-inline"}',
      escaped: String.raw`Command failed with {\"password\":\"private-escaped\"}`,
    };
    const before = JSON.stringify(source);
    const output = redactDiagnostics(source);
    const serialized = JSON.stringify(output);
    for (const secret of [
      "private-value",
      "private-key",
      "base64-private",
      "private-password",
      "private-query",
      "private-inline",
      "private-escaped",
      "user:password",
    ])
      expect(serialized).not.toContain(secret);
    expect(output.promptTokens).toBe(37);
    expect(output.argsJson).toContain("vault:/notes.md");
    expect(JSON.stringify(source)).toBe(before);
    expect(redactDiagnostics(output)).toEqual(output);
  });
  it("keeps the chosen default bounds and rejects forged capture expiry", () => {
    expect(DIAGNOSTIC_DEFAULTS).toEqual({ retentionDays: 7, maxBytes: 500_000_000 });
    const now = 1_000_000;
    expect(diagnosticCapturePolicy({ ...DIAGNOSTIC_DEFAULTS, exactCaptureUntil: now + EXACT_CAPTURE_MS }, now)).toBe("exact");
    expect(diagnosticCapturePolicy({ ...DIAGNOSTIC_DEFAULTS, exactCaptureUntil: now }, now)).toBe("redacted");
    expect(diagnosticCapturePolicy({ ...DIAGNOSTIC_DEFAULTS, exactCaptureUntil: now + EXACT_CAPTURE_MS + 1 }, now)).toBe("redacted");
    expect(diagnosticSettingsPatchSchema.safeParse({ exactCaptureUntil: now + 99999999 }).success).toBe(false);
    expect(diagnosticSettingsPatchSchema.safeParse({ maxBytes: -1 }).success).toBe(false);
  });
});

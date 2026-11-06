import { describe, expect, it, vi } from "vitest";
import { prepareInvocation } from "./prepare-invocation";
import { captureEnvironment, withTurnEnvironment } from "./environment";
import { estimateTokens } from "../../../shared/token-estimate";
import type { PreparationRequest } from "./contracts";
import { bindWebRouting } from "../routing";
import { requiresCurrentInformation } from "./current-information";
import { boundGrounding } from "./task-projection";
import { verifiedWebUrls } from "../../runtime/workflow-outcome";

describe("fresh main-owned environment", () => {
  it("refreshes main-owned time after a long approval wait before the next invocation", () => {
    const before = captureEnvironment({ now: new Date("2026-11-05T02:59:00Z"), timeZone: "America/Montevideo" });
    const after = captureEnvironment({ now: new Date("2026-11-05T03:01:00Z"), timeZone: "America/Montevideo" });
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      withTurnEnvironment(
        before,
        () => {
          expect(prepareInvocation({ purpose: "conversational", request: "Current news" }).instructions).toContain(
            '"localDate":"2026-11-04"',
          );
          elapsed = 120_000;
          expect(prepareInvocation({ purpose: "conversational", request: "Current news" }).instructions).toContain(
            '"localDate":"2026-11-05"',
          );
        },
        () => after,
      );
    } finally {
      clock.mockRestore();
    }
  });
  it("preserves a required question verbatim without imposing a citation format on it", () => {
    const prepared = prepareInvocation({
      purpose: "responder",
      value: { question: "Which source should I read?", findings: ["Web sources:\nhttps://example.com/one — Fixture — Forecast."] },
    });
    expect((prepared.outputJsonSchema!.properties as Record<string, { pattern?: string }>).text!.pattern).toBeUndefined();
    expect(prepared.instructions).not.toContain("Include a Markdown source link using at least one");
  });
  it("requests a cited web reply from the decoder while preserving the host citation guard", () => {
    const prepared = prepareInvocation({
      purpose: "responder",
      value: { findings: ["Web sources:\nhttps://example.com/one — Fixture — Forecast only."] },
    });
    const field = (prepared.outputJsonSchema!.properties as Record<string, { pattern?: string }>).text!;
    expect(field.pattern).toBeDefined();
    expect(new RegExp(field.pattern!, "u").test("Forecast only. [Source](https://example.com/one)")).toBe(true);
    expect(new RegExp(field.pattern!, "u").test("Forecast only.")).toBe(false);
    expect(prepared.instructions).toContain("https://example.com/one");
  });
  it("retains source identity when an oversized evidence collection is projected", () => {
    const projected = boundGrounding([
      "Web sources:\n" +
        Array.from({ length: 30 }, (_, i) => `https://example.org/${i} — Source ${i} — ${"evidence ".repeat(30)}`).join("\n"),
    ]);
    expect(projected.omitted).toBeGreaterThan(0);
    expect(verifiedWebUrls(projected.findings)).toContain("https://example.org/0");
    expect(projected.findings.join("\n").length).toBeLessThanOrEqual(6000);
  });
  it("routes the current midterms question to usable retrieval and preserves explicit local scope", () => {
    expect(requiresCurrentInformation("How are you doing?")).toBe(false);
    const decision = { kind: "new", workflowId: "conversational", hints: { kind: "answer", target: "none" } } as const;
    expect(bindWebRouting(decision, "How are the midterm elections going?", "ready")).toMatchObject({ hints: { target: "web" } });
    expect(bindWebRouting({ ...decision, targetHint: "nous" }, "Find current election notes in my vault", "ready")).toMatchObject({
      targetHint: "nous",
      hints: { target: "none" },
    });
    expect(bindWebRouting(decision, "How are the midterm elections going?", "disabled")).toEqual(decision);
  });
  it("uses the local calendar date across the UTC boundary without inferring location", () => {
    const snapshot = captureEnvironment({ now: new Date("2026-11-04T02:23:29Z"), timeZone: "America/Montevideo", locale: "en-US" });
    expect(snapshot.localDate).toBe("2026-11-03");
    expect(snapshot.utcOffset).toBe("GMT-03:00");
    expect(snapshot.location).toBe("unknown");
    expect(estimateTokens(JSON.stringify(snapshot))).toBeLessThanOrEqual(150);
  });
  it("handles DST and timezone overrides deterministically", () => {
    const now = new Date("2026-11-01T06:30:00Z");
    expect(captureEnvironment({ now, timeZone: "America/New_York" }).utcOffset).toBe("GMT-05:00");
    expect(captureEnvironment({ now, timeZone: "Asia/Tokyo" }).localDate).toBe("2026-11-01");
  });
  it("shares one authoritative snapshot across roles and retains historical user intent", () => {
    const snapshot = captureEnvironment({ now: new Date("2026-11-04T02:23:29Z"), timeZone: "America/Montevideo" });
    withTurnEnvironment(snapshot, () => {
      const requests: PreparationRequest[] = [
        { purpose: "conversational", request: "2024 US results" },
        ...(["writer", "commander", "responder"] as const).map((purpose) => ({
          purpose,
          value: { request: "2024 US results", environment: "2024" },
        })),
      ];
      for (const request of requests) {
        const prepared = prepareInvocation(request);
        expect(prepared.instructions).toContain('"localDate":"2026-11-03"');
        expect(prepared.instructions).toContain("Explicit historical dates");
        expect(JSON.stringify(prepared.task)).toContain("2024 US results");
      }
    });
  });
  it("keeps the subject of a short web follow-up as task data", () => {
    const prepared = prepareInvocation({
      purpose: "conversational",
      request: "Search online",
      contentRefs: [
        { messageId: "q", excerpt: "How are the US midterm elections going?" },
        { messageId: "a", excerpt: "I cannot supply live results." },
      ],
    });
    expect(JSON.stringify(prepared.task)).toContain("How are the US midterm elections going?");
    expect(prepared.instructions).toContain("resolvedTask");
  });
});

import { describe, expect, it } from "vitest";
import { validateCoverageSemantics, type CoverageCase, type CoverageEntryFacts } from "./coverage-join";

const cases: CoverageCase[] = [{ id: "c1", semantics: "read", actions: ["a.one"] }];
const facts = (over: Partial<CoverageEntryFacts> = {}): CoverageEntryFacts => ({
  id: "a.one",
  classification: "supported",
  caseId: "c1",
  effect: "read",
  approval: "none",
  steps: ["wf@1.step"],
  modelCaseId: "m1",
  ...over,
});
const run = (entry: CoverageEntryFacts, computed: string[], models = ["m1"]): string =>
  validateCoverageSemantics({
    entries: [entry],
    cases,
    computedSteps: new Map([[entry.id, computed]]),
    modelCaseIds: new Set(models),
  }).join("|");

describe("coverage semantics rejects stale surfaces and mismatched behaviour classes", () => {
  it("passes a consistent entry", () => {
    expect(run(facts(), ["wf@1.step"])).toBe("");
  });
  it("flags surface drift and unexpected human-only exposure", () => {
    expect(run(facts(), ["wf@1.step", "compat"])).toContain("stale surface");
    expect(run(facts({ steps: [], classification: "human-only", caseId: undefined, modelCaseId: undefined }), ["wf@1.step"])).toContain(
      "is exposed",
    );
  });
  it("flags behaviour-class mismatches", () => {
    expect(run(facts({ approval: "required" }), ["wf@1.step"])).toContain("requires approval");
    expect(run(facts({ effect: "process" }), ["wf@1.step"])).toContain("is a process");
    expect(run(facts({ effect: "write" }), ["wf@1.step"])).toContain("writes but case");
  });
  it("flags missing or unknown real-model cases", () => {
    expect(run(facts({ modelCaseId: undefined }), ["wf@1.step"])).toContain("no real-model case");
    expect(run(facts({ modelCaseId: "ghost" }), ["wf@1.step"])).toContain("unknown model case");
  });
});

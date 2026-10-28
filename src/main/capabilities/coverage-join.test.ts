import { describe, expect, it } from "vitest";
import { validateCoverageJoin, type CoverageCase, type CoverageEntryRef } from "./coverage-join";

const cases: CoverageCase[] = [{ id: "c1", semantics: "read", actions: ["a.one"] }];
const base: Parameters<typeof validateCoverageJoin>[0] = {
  entries: [{ id: "a.one", classification: "supported", caseId: "c1" }] satisfies CoverageEntryRef[],
  cases,
  observed: new Map([["c1", new Set(["a.one"])]]),
  catalogIds: new Set(["a.one"]),
};

describe("coverage join rejects non-executable evidence", () => {
  it("passes only a declared, executed and observed case", () => {
    expect(validateCoverageJoin(base)).toEqual([]);
  });
  it("rejects absent, unknown, undeclared, unexecuted, duplicate, stale and exposed-human-only entries", () => {
    const join = (patch: Partial<typeof base>): string => validateCoverageJoin({ ...base, ...patch }).join("|");
    expect(join({ entries: [{ id: "a.one", classification: "supported" }] })).toContain("no executable case");
    expect(join({ entries: [{ id: "a.one", classification: "supported", caseId: "zz" }] })).toContain("unknown case");
    expect(join({ cases: [{ id: "c1", semantics: "read", actions: ["other"] }] })).toContain("does not declare");
    expect(join({ observed: new Map() })).toContain("did not execute");
    expect(join({ cases: [...cases, ...cases] })).toContain("duplicate case id");
    expect(join({ catalogIds: new Set() })).toContain("stale coverage entry");
    expect(join({ catalogIds: new Set(["a.one", "a.two"]) })).toContain("a.two has no coverage entry");
    expect(join({ entries: [{ id: "a.one", classification: "human-only", caseId: "c1" }] })).toContain("must not be exercised");
  });
});

import { describe, expect, it } from "vitest";
import {
  benchmarkMode,
  enforceGate,
  validateAcceptanceFile,
  validateCaseSet,
  validateObsidianRecord,
  validateRoutingRecord,
  validateWorkflowRecord,
  type AcceptanceFile,
} from "./gates";

const passedCheckpoint = (id: number): NonNullable<AcceptanceFile["checkpoints"]>[number] => ({
  id,
  status: "passed" as const,
  commands: [{ command: "npx vitest run", cwd: ".", exitCode: 0 }],
  evidence: [`e${id}.log`],
});
const goodFile = (): AcceptanceFile => ({
  schemaVersion: 1,
  startedAt: "2026-10-25T00:00:00Z",
  identity: { verbo: "a", alo: "b", bundle: "c" },
  model: { name: "m", numCtx: 8192 },
  checkpoints: [0, 1, 2, 3, 4, 5, 6, 7, 8].map(passedCheckpoint),
  unresolved: [],
});

describe("acceptance validators reject bad evidence", () => {
  it("accepts a complete file and rejects each kind of defect", () => {
    expect(validateAcceptanceFile(goodFile(), () => true)).toEqual([]);
    expect(validateAcceptanceFile(goodFile(), () => false).join()).toContain("evidence missing");
    const incomplete = goodFile();
    incomplete.checkpoints = incomplete.checkpoints!.slice(0, 8);
    expect(validateAcceptanceFile(incomplete, () => true)).toContain("missing checkpoint 8");
    const failedCommand = goodFile();
    failedCommand.checkpoints![3]!.commands![0]!.exitCode = 1;
    expect(validateAcceptanceFile(failedCommand, () => true).join()).toContain("command failed");
    const handEdited = goodFile();
    handEdited.checkpoints![5] = { id: 5, status: "passed" };
    expect(validateAcceptanceFile(handEdited, () => true).join()).toContain("no recorded commands");
    const failed = goodFile();
    failed.checkpoints![2]!.status = "failed";
    expect(validateAcceptanceFile(failed, () => true)).toContain("checkpoint 2 is failed");
    const unresolved = goodFile();
    unresolved.unresolved = ["live search"];
    expect(validateAcceptanceFile(unresolved, () => true).join()).toContain("unresolved");
  });

  it("rejects missing, duplicate, unexpected and failed case results", () => {
    expect(validateCaseSet([{ id: "a", passed: true }], ["a"])).toEqual([]);
    expect(validateCaseSet([{ id: "a", passed: false }], ["a"])).toEqual(["failed case a"]);
    expect(validateCaseSet([], ["a"])).toEqual(["missing case a"]);
    expect(
      validateCaseSet(
        [
          { id: "a", passed: true },
          { id: "a", passed: true },
        ],
        ["a"],
      ),
    ).toEqual(["duplicate case a"]);
    expect(validateCaseSet([{ id: "z", passed: true }], [])).toEqual(["unexpected case z"]);
  });

  it("enforces routing accuracy, critical cases, blocked runs and coverage of required requests", () => {
    const criteria = { minAccuracy: 0.95, critical: (row: { group?: string }) => row.group === "critical", requiredRequests: ["atm"] };
    const row = (request: string, correct: boolean, group = "plain"): { request: string; correct: boolean; group: string } => ({
      request,
      correct,
      group,
    });
    const good = { cases: [...Array.from({ length: 19 }, (_, i) => row(`r${i}`, true)), row("atm", true, "critical")] };
    expect(validateRoutingRecord(good, criteria)).toEqual([]);
    const criticalMiss = { cases: [...good.cases.slice(0, 19), row("atm", false, "critical")] };
    expect(validateRoutingRecord(criticalMiss, criteria).join()).toContain("critical routing case failed: atm");
    const lowAccuracy = { cases: [row("atm", true, "critical"), row("a", false), row("b", false)] };
    expect(validateRoutingRecord(lowAccuracy, criteria).join()).toContain("below");
    expect(validateRoutingRecord({ status: "blocked", error: "down" }, criteria)[0]).toContain("blocked");
    expect(validateRoutingRecord({ cases: [row("a", true)] }, criteria)).toContain("routing case not run: atm");
  });

  it("rejects unexpected awaiting-input, missing effects and disabled fixture effects", () => {
    const expectations = [
      { request: "env", status: "completed" as const, minDispatches: 1 },
      { request: "save", status: "completed" as const, continuation: { execution: "completed" as const, minEffects: 1 } },
    ];
    const ok = {
      local: [{ request: "l", correct: true }],
      workflows: [
        { request: "env", status: "completed", commandDispatches: 1 },
        { request: "save", status: "awaiting_input", continuation: { execution: "completed", effectsAfterResume: 1 } },
      ],
    };
    expect(validateWorkflowRecord(ok, expectations, 1)).toEqual([]);
    const awaiting = { ...ok, workflows: [{ request: "env", status: "awaiting_input", commandDispatches: 0 }, ok.workflows[1]] };
    expect(validateWorkflowRecord(awaiting, expectations, 1).join()).toContain("expected completed: env");
    expect(validateWorkflowRecord({ local: [], workflows: [] }, expectations, 1).join()).toContain("workflow case not run: env");
    const disabled = { cases: [{ operation: "write", status: "failed", error: "fixture_effects_disabled", effects: 0 }] };
    expect(validateObsidianRecord(disabled, ["write"]).join()).toContain("fixture_effects_disabled");
    expect(validateObsidianRecord({ cases: [{ operation: "write", status: "completed", effects: 1 }] }, ["write"])).toEqual([]);
    expect(validateObsidianRecord({ cases: [{ operation: "write", status: "completed", effects: 0 }] }, ["write"]).join()).toContain(
      "no verified effect",
    );
  });

  it("throws in acceptance mode and only returns problems in labelled measurement mode", () => {
    expect(() => enforceGate("x", ["bad"], "acceptance")).toThrow(/acceptance failed/);
    expect(enforceGate("x", ["bad"], "measure")).toEqual(["bad"]);
    expect(benchmarkMode({})).toBe("acceptance");
    expect(benchmarkMode({ VERBO_BENCHMARK_MODE: "measure" })).toBe("measure");
  });
});

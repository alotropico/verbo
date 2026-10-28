/**
 * Join between the command coverage map and executable fixture cases. A mapped action counts as
 * covered only when a registered case names it AND that case was actually executed in this run
 * and observed dispatching the action; test-title strings are never consulted.
 */
export type CoverageCase = {
  id: string;
  semantics: "read" | "mutation" | "denial" | "pagination" | "error" | "process" | "approval";
  /** Action ids this case is declared to dispatch and assert. */
  actions: readonly string[];
};

export type CoverageEntryRef = { id: string; classification: "supported" | "vault-prerequisite" | "human-only"; caseId?: string };

export function validateCoverageJoin(input: {
  entries: readonly CoverageEntryRef[];
  cases: readonly CoverageCase[];
  /** Case id → action ids the executed case observably dispatched. */
  observed: ReadonlyMap<string, ReadonlySet<string>>;
  catalogIds: ReadonlySet<string>;
}): string[] {
  const problems: string[] = [];
  const byId = new Map<string, CoverageCase>();
  for (const testCase of input.cases) {
    if (byId.has(testCase.id)) problems.push(`duplicate case id ${testCase.id}`);
    byId.set(testCase.id, testCase);
  }
  const entryIds = new Set<string>();
  for (const entry of input.entries) {
    if (entryIds.has(entry.id)) problems.push(`duplicate coverage entry ${entry.id}`);
    entryIds.add(entry.id);
    if (!input.catalogIds.has(entry.id)) problems.push(`stale coverage entry ${entry.id}: not in the active catalog`);
    if (entry.classification === "human-only") {
      if (entry.caseId) problems.push(`human-only ${entry.id} must not be exercised as a model case`);
      continue;
    }
    if (!entry.caseId) {
      problems.push(`no executable case for ${entry.id}`);
      continue;
    }
    const testCase = byId.get(entry.caseId);
    if (!testCase) {
      problems.push(`${entry.id} references unknown case ${entry.caseId}`);
      continue;
    }
    if (!testCase.actions.includes(entry.id)) problems.push(`case ${entry.caseId} does not declare ${entry.id}`);
    if (!input.observed.get(entry.caseId)?.has(entry.id)) problems.push(`case ${entry.caseId} did not execute ${entry.id}`);
  }
  for (const id of input.catalogIds) if (!entryIds.has(id)) problems.push(`catalog action ${id} has no coverage entry`);
  return problems;
}

export type CoverageEntryFacts = CoverageEntryRef & {
  effect: "read" | "write" | "process" | "launch";
  approval: "none" | "required";
  steps: readonly string[];
  modelCaseId?: string;
};

/**
 * Semantic checks beyond existence: the case that covers an action must exercise the class of behaviour the
 * action has (approval, process, mutation), the declared surface must equal the computed one (stale metadata
 * and unexpected exposure fail), and every model case id must be defined.
 */
export function validateCoverageSemantics(input: {
  entries: readonly CoverageEntryFacts[];
  cases: readonly CoverageCase[];
  computedSteps: ReadonlyMap<string, readonly string[]>;
  modelCaseIds: ReadonlySet<string>;
}): string[] {
  const problems: string[] = [];
  const byId = new Map(input.cases.map((testCase) => [testCase.id, testCase]));
  for (const entry of input.entries) {
    const computed = [...(input.computedSteps.get(entry.id) ?? [])].sort();
    const declared = [...entry.steps].sort();
    if (JSON.stringify(computed) !== JSON.stringify(declared))
      problems.push(`stale surface for ${entry.id}: declared [${declared.join(", ")}] but computed [${computed.join(", ")}]`);
    if (entry.classification === "human-only") {
      if (computed.length) problems.push(`human-only ${entry.id} is exposed to ${computed.join(", ")}`);
      if (entry.modelCaseId) problems.push(`human-only ${entry.id} must not have a model case`);
      continue;
    }
    const testCase = entry.caseId ? byId.get(entry.caseId) : undefined;
    if (testCase) {
      if (entry.approval === "required" && testCase.semantics !== "approval")
        problems.push(`${entry.id} requires approval but case ${testCase.id} is ${testCase.semantics}`);
      if (entry.effect === "process" && testCase.semantics !== "process")
        problems.push(`${entry.id} is a process but case ${testCase.id} is ${testCase.semantics}`);
      if (entry.effect === "write" && entry.approval === "none" && testCase.semantics !== "mutation")
        problems.push(`${entry.id} writes but case ${testCase.id} is ${testCase.semantics}`);
    }
    if (!entry.modelCaseId) problems.push(`no real-model case for ${entry.id}`);
    else if (!input.modelCaseIds.has(entry.modelCaseId)) problems.push(`${entry.id} references unknown model case ${entry.modelCaseId}`);
  }
  return problems;
}

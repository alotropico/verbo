/**
 * Release-acceptance validators. Benchmarks and the acceptance file use these so a run that only
 * *measured* behaviour (or recorded failures) cannot be mistaken for a passing gate.
 */

export type CaseResult = { id: string; passed: boolean };

export const ACCEPTANCE_CHECKPOINTS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

/** Reject missing, duplicate, unknown and failed cases. */
export function validateCaseSet(results: readonly CaseResult[], required: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    if (seen.has(result.id)) problems.push(`duplicate case ${result.id}`);
    seen.add(result.id);
    if (!result.passed) problems.push(`failed case ${result.id}`);
  }
  for (const id of required) if (!seen.has(id)) problems.push(`missing case ${id}`);
  for (const id of seen) if (!required.includes(id)) problems.push(`unexpected case ${id}`);
  return problems;
}

type RoutingRow = { group?: string; request?: string; correct?: boolean; invalid?: boolean };
export type RoutingCriteria = { minAccuracy: number; critical: (row: RoutingRow) => boolean; requiredRequests: readonly string[] };

export function validateRoutingRecord(record: { status?: string; error?: string; cases?: unknown }, criteria: RoutingCriteria): string[] {
  if (record.status === "blocked") return [`routing blocked: ${record.error ?? "model unavailable"}`];
  const rows = Array.isArray(record.cases) ? (record.cases as RoutingRow[]) : [];
  if (rows.length === 0) return ["routing produced no cases"];
  const problems: string[] = [];
  const correct = rows.filter((row) => row.correct === true).length;
  if (correct / rows.length < criteria.minAccuracy) {
    problems.push(`routing accuracy ${correct}/${rows.length} is below ${criteria.minAccuracy}`);
  }
  for (const row of rows) {
    if (row.invalid) problems.push(`routing invalid result: ${row.request}`);
    if (row.correct !== true && criteria.critical(row)) problems.push(`critical routing case failed: ${row.request}`);
  }
  const requests = new Set(rows.map((row) => row.request));
  for (const request of criteria.requiredRequests) if (!requests.has(request)) problems.push(`routing case not run: ${request}`);
  return problems;
}

type WorkflowRow = {
  request?: string;
  error?: string;
  status?: string;
  effects?: number;
  commandDispatches?: number;
  continuation?: { execution?: string; effectsAfterResume?: number };
};
export type WorkflowExpectation = {
  request: string;
  status: "completed";
  minDispatches?: number;
  minEffects?: number;
  continuation?: { execution: "completed"; minEffects?: number };
};

export function validateWorkflowRecord(
  record: { local?: unknown; workflows?: unknown },
  expectations: readonly WorkflowExpectation[],
  requiredLocal: number,
): string[] {
  const problems: string[] = [];
  const local = Array.isArray(record.local) ? (record.local as { correct?: boolean; request?: string }[]) : [];
  if (local.length < requiredLocal) problems.push(`local decisions: ${local.length}/${requiredLocal} ran`);
  for (const row of local) if (row.correct !== true) problems.push(`local decision failed: ${row.request}`);
  const rows = Array.isArray(record.workflows) ? (record.workflows as WorkflowRow[]) : [];
  for (const expected of expectations) {
    const row = rows.find((candidate) => candidate.request === expected.request);
    if (!row) {
      problems.push(`workflow case not run: ${expected.request}`);
      continue;
    }
    if (row.error) problems.push(`workflow error (${expected.request}): ${row.error}`);
    if (expected.continuation) {
      if (row.status !== "awaiting_input") problems.push(`workflow should await input before continuation: ${expected.request}`);
      else if (row.continuation?.execution !== expected.continuation.execution) {
        problems.push(`continuation ended ${row.continuation?.execution ?? "unresolved"}: ${expected.request}`);
      }
      if ((row.continuation?.effectsAfterResume ?? 0) < (expected.continuation.minEffects ?? 0)) {
        problems.push(`continuation effects missing: ${expected.request}`);
      }
    } else if (row.status !== expected.status) {
      problems.push(`workflow ${row.status ?? "no status"}, expected ${expected.status}: ${expected.request}`);
    }
    if ((row.commandDispatches ?? 0) < (expected.minDispatches ?? 0)) problems.push(`required dispatch missing: ${expected.request}`);
    if ((row.effects ?? 0) < (expected.minEffects ?? 0)) problems.push(`required effect missing: ${expected.request}`);
  }
  return problems;
}

type ObsidianRow = { operation?: string; error?: string; status?: string; effects?: number };

/** Success scenarios must perform fixture effects; `fixture_effects_disabled` is never success evidence. */
export function validateObsidianRecord(record: { cases?: unknown }, requiredOperations: readonly string[]): string[] {
  const rows = Array.isArray(record.cases) ? (record.cases as ObsidianRow[]) : [];
  const problems: string[] = [];
  for (const operation of requiredOperations) {
    const row = rows.find((candidate) => candidate.operation === operation);
    if (!row) {
      problems.push(`obsidian case not run: ${operation}`);
      continue;
    }
    if (JSON.stringify(row).includes("fixture_effects_disabled")) problems.push(`obsidian ${operation} hit fixture_effects_disabled`);
    if (row.error) problems.push(`obsidian ${operation} error: ${row.error}`);
    if (row.status !== "completed") problems.push(`obsidian ${operation} ended ${row.status ?? "without status"}`);
    if ((row.effects ?? 0) < 1) problems.push(`obsidian ${operation} performed no verified effect`);
  }
  return problems;
}

export type AcceptanceCheckpoint = {
  id: number;
  status: "pending" | "in_progress" | "passed" | "failed" | "blocked";
  mappedDefects?: string[];
  changedFiles?: string[];
  caseIds?: string[];
  commands?: { command: string; cwd: string; exitCode: number }[];
  evidence?: string[];
  limitations?: string[];
};
export type AcceptanceFile = {
  schemaVersion: number;
  startedAt?: string;
  finishedAt?: string;
  identity?: { verbo?: string; alo?: string; bundle?: string };
  model?: { name?: string; numCtx?: number };
  checkpoints?: AcceptanceCheckpoint[];
  unresolved?: string[];
};

export function validateAcceptanceFile(file: AcceptanceFile, evidenceExists: (path: string) => boolean): string[] {
  const problems: string[] = [];
  if (file.schemaVersion !== 1) problems.push("unsupported schemaVersion");
  if (!file.startedAt) problems.push("missing run timestamp");
  if (!file.identity?.verbo || !file.identity.alo || !file.identity.bundle) problems.push("missing source/bundle identity");
  if (!file.model?.name || !file.model.numCtx) problems.push("missing configured model/context");
  if (!Array.isArray(file.unresolved)) problems.push("missing unresolved list");
  else if (file.unresolved.length > 0) problems.push(`unresolved items: ${file.unresolved.length}`);
  const byId = new Map<number, AcceptanceCheckpoint>();
  for (const checkpoint of file.checkpoints ?? []) {
    if (byId.has(checkpoint.id)) problems.push(`duplicate checkpoint ${checkpoint.id}`);
    byId.set(checkpoint.id, checkpoint);
  }
  let priorPassed = true;
  for (const id of ACCEPTANCE_CHECKPOINTS) {
    const checkpoint = byId.get(id);
    if (!checkpoint) {
      problems.push(`missing checkpoint ${id}`);
      priorPassed = false;
      continue;
    }
    if (checkpoint.status !== "passed") {
      problems.push(`checkpoint ${id} is ${checkpoint.status}`);
      priorPassed = false;
      continue;
    }
    if (!priorPassed) problems.push(`checkpoint ${id} passed while a prerequisite did not`);
    if (!checkpoint.commands?.length) problems.push(`checkpoint ${id} has no recorded commands`);
    for (const command of checkpoint.commands ?? []) {
      if (command.exitCode !== 0) problems.push(`checkpoint ${id} command failed (${command.exitCode}): ${command.command}`);
    }
    if (!checkpoint.evidence?.length) problems.push(`checkpoint ${id} has no evidence files`);
    for (const path of checkpoint.evidence ?? []) {
      if (!evidenceExists(path)) problems.push(`checkpoint ${id} evidence missing: ${path}`);
    }
  }
  return problems;
}

/** Throw when acceptance is enforced; measurement mode returns the problems for labelling instead. */
export function enforceGate(label: string, problems: readonly string[], mode: "acceptance" | "measure"): string[] {
  if (mode === "acceptance" && problems.length > 0) {
    throw new Error(`${label} acceptance failed:\n- ${problems.join("\n- ")}`);
  }
  return [...problems];
}

/** Benchmarks enforce unless explicitly run as non-acceptance measurement. */
export function benchmarkMode(env: NodeJS.ProcessEnv = process.env): "acceptance" | "measure" {
  return env.VERBO_BENCHMARK_MODE === "measure" ? "measure" : "acceptance";
}

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cpus, totalmem } from "node:os";
import { it } from "vitest";
import { DEFAULT_CHAT_SETTINGS, OLLAMA_BASE_URL } from "../../shared/config";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { MODEL_CASES } from "../acceptance/model-cases";
import { benchmarkMode, enforceGate, validateCaseSet } from "../acceptance/gates";
import { runModelCase, type ModelCaseResult } from "../test-support/model-case-runner";

/**
 * Real-model acceptance over every defined case (src/main/acceptance/model-cases.ts) through the production
 * path with the configured model. VERBO_QWEN_CASES (comma-separated ids) restricts the run and labels it
 * non-acceptance; VERBO_QWEN_REPETITIONS repeats each case (every sample must pass); VERBO_BENCHMARK_MODE=measure
 * records without enforcing.
 */
it.skipIf(process.env.VERBO_QWEN_MODEL_CASES !== "1")(
  "runs all real-model command, approval, paging, web and continuation cases",
  async () => {
    let configured = { ...DEFAULT_CHAT_SETTINGS };
    try {
      configured = chatSettingsSchema.parse(JSON.parse(readFileSync(join(process.env.APPDATA ?? "", "verbo", "settings.json"), "utf8")));
    } catch {
      /* Installed default when no configuration is available. */
    }
    const subset = (process.env.VERBO_QWEN_CASES ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const repetitions = Math.max(1, Number(process.env.VERBO_QWEN_REPETITIONS ?? 1));
    const cases = subset.length ? MODEL_CASES.filter((modelCase) => subset.includes(modelCase.id)) : MODEL_CASES;
    const root = join(process.cwd(), ".tmp", "scratch");
    mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(join(root, `${new Date().toISOString().slice(0, 10)}-qwen-models-`));
    const file = join(directory, "results.json");
    const results: (ModelCaseResult & { repetition: number })[] = [];
    const record: Record<string, unknown> = {
      startedAt: new Date().toISOString(),
      configured,
      cpu: cpus()[0]?.model,
      memoryBytes: totalmem(),
      subset: subset.length ? subset : "all",
      repetitions,
      cases: results,
    };
    try {
      const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
      record.installedModels = await response.json();
      if (!response.ok) throw new Error(`Ollama tags returned ${response.status}`);
      try {
        const version = await fetch(`${OLLAMA_BASE_URL}/api/show`, {
          method: "POST",
          body: JSON.stringify({ model: configured.model }),
          signal: AbortSignal.timeout(8000),
        });
        const show = (await version.json()) as { details?: unknown; modified_at?: string; digest?: string };
        record.model = { name: configured.model, details: show.details, modifiedAt: show.modified_at };
      } catch {
        /* model details are best-effort evidence */
      }
    } catch (error) {
      record.status = "blocked";
      record.error = String(error);
      writeFileSync(file, JSON.stringify(record, null, 2));
      enforceGate("Qwen model cases", [`blocked: ${String(error)}`], benchmarkMode());
      return;
    }
    for (const modelCase of cases)
      for (let repetition = 1; repetition <= repetitions; repetition++) {
        const result = await runModelCase(modelCase, { configured });
        results.push({ ...result, repetition });
        writeFileSync(file, JSON.stringify(record, null, 2));
      }
    const expected = cases.flatMap((modelCase) => Array.from({ length: repetitions }, (_, index) => `${modelCase.id}#${index + 1}`));
    const problems = validateCaseSet(
      results.map((result) => ({ id: `${result.id}#${result.repetition}`, passed: result.passed })),
      expected,
    );
    if (subset.length) problems.push(`subset run (${subset.join(",")}) is not release acceptance`);
    const mode = benchmarkMode();
    record.acceptanceProblems = problems;
    record.status = mode === "measure" ? "measured (non-acceptance)" : problems.length ? "failed" : "accepted";
    record.finishedAt = new Date().toISOString();
    writeFileSync(file, JSON.stringify(record, null, 2));
    enforceGate("Qwen model cases", problems, mode);
  },
  7_200_000,
);

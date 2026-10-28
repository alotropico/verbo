import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { OBSIDIAN_OPERATIONS } from "../acceptance/corpus";
import { MODEL_CASES } from "../acceptance/model-cases";
import { benchmarkMode, enforceGate, validateObsidianRecord } from "../acceptance/gates";
import { runModelCase } from "../test-support/model-case-runner";

/**
 * Real-model Obsidian compositions through the native Alo handlers against a temporary vault: the router,
 * decision, writer and commander roles run for real and every success must be a verified file effect.
 * (The earlier fixture registry that answered `fixture_effects_disabled` measured selection only and is gone.)
 */
it.skipIf(process.env.VERBO_QWEN_OBSIDIAN_BENCHMARK !== "1")(
  "runs all five real-Qwen Obsidian compositions against native handlers and a temporary vault",
  async () => {
    let settings = DEFAULT_CHAT_SETTINGS;
    try {
      settings = chatSettingsSchema.parse(JSON.parse(readFileSync(join(process.env.APPDATA ?? "", "verbo", "settings.json"), "utf8")));
    } catch {
      /* Installed configured default. */
    }
    const root = join(process.cwd(), ".tmp", "scratch");
    mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(join(root, `${new Date().toISOString().slice(0, 10)}-qwen-obsidian-`));
    const record = {
      settings,
      root: directory,
      startedAt: new Date().toISOString(),
      finishedAt: "",
      effects: "native Alo handlers, temporary vault",
      cases: [] as unknown[],
    };
    const save = (): void => writeFileSync(join(directory, "results.json"), JSON.stringify(record, null, 2));
    const operationCase = {
      write: "obsidian-write",
      edit: "obsidian-edit",
      move: "obsidian-move",
      rename: "obsidian-rename",
      delete: "obsidian-delete",
    } as const;
    for (const operation of OBSIDIAN_OPERATIONS) {
      const modelCase = MODEL_CASES.find((candidate) => candidate.id === operationCase[operation])!;
      const result = await runModelCase(modelCase, { configured: settings });
      record.cases.push({
        operation,
        request: modelCase.request,
        workflow: result.workflow,
        status: result.executionStatus,
        // The case passes only when its file effects, approvals and receipts were verified on disk.
        effects: result.passed ? 1 : 0,
        failures: result.failures,
        dispatches: result.actions,
        finalText: result.finalText,
        latencyMs: result.latencyMs,
        ...(result.error ? { error: result.error } : {}),
      });
      save();
    }
    record.finishedAt = new Date().toISOString();
    const problems = validateObsidianRecord(record, OBSIDIAN_OPERATIONS);
    Object.assign(record, { mode: benchmarkMode(), acceptanceProblems: problems });
    save();
    enforceGate("Qwen Obsidian", problems, benchmarkMode());
  },
  1_800_000,
);

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { titleFromTask } from "../../shared/thread-title";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { runModelCase } from "../test-support/model-case-runner";
import { createRegistry } from "../test-support/registry";
import { inferenceMeasurements } from "../runtime/prompt-eval";
import { createRequestGate } from "../runtime/request-gate";
import { createWorkflowRegistry } from "../workflows/registry";
import { createTurnBudget } from "./invoke";
import { routeGlobalRequest } from "./routing";

// Only fixture files are read. Measure from controller admission through final confirmation.
const writes = [
  ["Save a note to remember fixing last section", "Inbox", ["fix", "last section"]],
  ["Write down that I need to check the last paragraph", "Inbox", ["check", "last paragraph"]],
  ["Leave a reminder to finish that later", "Inbox", ["finish", "later"]],
  ["Save a note to remember updating AGS in the vault's root", "", ["update", "ags"]],
  ["Leave me a reminder about updating AGS", "Inbox", ["update", "ags"]],
  ["Jot down a reminder in Errands to pick up the dry cleaning on Friday.", "Errands", ["dry cleaning", "friday"]],
  ["In the root of my vault, put a to-do about running the integration tests.", "", ["integration tests"]],
  ["Please add a task to my vault to call Mar\u00eda at 3 pm tomorrow.", "Inbox", ["mar\u00eda", "3", "pm", "tomorrow"]],
  ["In my vault, create a reminder called Travel to check the visa rules.", "Inbox", ["visa", "rules"], "Travel"],
  // Additional requests kept separate from the initial prompt experiments.
  ["Can you put a reminder in my vault to rotate the API keys next week?", "Inbox", ["api", "keys", "next week"]],
  ["Make a note at the root of my vault reminding me to water the basil.", "", ["water", "basil"]],
  ["Add a to-do in Errands for returning the library books.", "Errands", ["library", "books"]],
  ["Please save a reminder to back up the photos before Sunday.", "Inbox", ["back up", "photos", "sunday"]],
] as const;

const controls = [
  ["How should I phrase a reminder to wash the dishes?", ["conversational"]],
  ["Fix the last paragraph in my existing note.", ["obsidian", "clarify"]],
  ["Don't save a reminder to call the dentist.", ["conversational", "clarify"]],
  ["Create a reminder note to renew my passport only if one doesn't already exist.", ["clarify", "commander"]],
  ["What reminders are in my vault?", ["commander"]],
  ["Move my shopping reminder to the Archive folder.", ["obsidian"]],
  ["Set an alarm for 9am.", ["conversational", "clarify"]],
] as const;

it.skipIf(process.env.VERBO_REMINDER_BENCHMARK !== "1")(
  "times one real inference and one verified save per reminder, then checks non-create routes",
  async ({ onTestFinished }) => {
    const configured = chatSettingsSchema.parse(JSON.parse(readFileSync(join(process.env.APPDATA!, "verbo", "settings.json"), "utf8")));
    if (process.env.VERBO_REMINDER_OWN_SERVICE === "1") {
      const { createRunnerModelService } = await import("../services/service-host");
      const { preloadDecisionModel } = await import("../services/ollama");
      const service = createRunnerModelService();
      onTestFinished(() => service.shutdown());
      const start = performance.now();
      const status = await service.boot();
      expect(status).toMatchObject({ state: "ready", owned: true });
      const ready = performance.now();
      await preloadDecisionModel(configured);
      console.log(JSON.stringify({
        pid: status.pid, bootMs: Math.round(ready - start), preloadMs: Math.round(performance.now() - ready),
      }));
    }
    const times: number[] = [];
    const runs = Number(process.env.VERBO_REMINDER_RUNS ?? 1);
    if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error("Expected 1 to 10 runs.");
    for (let run = 1; run <= runs; run++) {
      for (const [request, folder, terms, title] of writes) {
        const saved: { path: string; content: string }[] = [];
        let chatTitle: string | undefined;
        const timing: Record<string, number> = {};
        const lastId = inferenceMeasurements.list().at(-1)?.requestId;
        const fetch = vi.spyOn(globalThis, "fetch");
        const result = await runModelCase({
          id: "single-inference-reminder", family: "obsidian", behaviorClass: "mutation", request,
          fixture: { vault: {
            ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
            "Errands/.keep": "",
          } },
          expect: { states: ["completed"], actions: ["obsidian.create"], workflow: "obsidian" },
        }, {
          configured,
          preloadAlo: process.env.VERBO_REMINDER_LAZY_ALO !== "1",
          inspectTitle: (value) => { chatTitle = value; },
          inspectTurn: (vault, ms, events) => {
            for (const event of events) {
              if (event.type === "routing_stage" && event.stage.durationMs != null) timing.routing = event.stage.durationMs;
              if (event.type === "stage" && event.stage.durationMs != null) timing[event.stage.label] = event.stage.durationMs;
            }
            const model = inferenceMeasurements.list().at(-1);
            if (model && model.requestId !== lastId) {
              timing.model = model.wallTimeMs ?? 0;
              timing.queue = model.queueWaitMs ?? 0;
              timing.load = Math.round((model.loadDurationNs ?? 0) / 1e6);
              timing.prompt = Math.round((model.promptEvalDurationNs ?? 0) / 1e6);
              timing.generation = Math.round((model.evalDurationNs ?? 0) / 1e6);
              timing.tokens = model.generatedTokens ?? 0;
              timing.outsideModel = Math.round(ms - timing.model);
            }
            times.push(Math.round(ms));
            for (const file of readdirSync(vault, { recursive: true, encoding: "utf8" })) {
              if (file.endsWith(".md")) saved.push({ path: file.replaceAll("\\", "/"), content: readFileSync(join(vault, file), "utf8") });
            }
          },
        });
        const calls = fetch.mock.calls.filter(([url]) => String(url).endsWith("/api/chat")).length;
        fetch.mockRestore();
        console.log(JSON.stringify({ run, request, ms: times.at(-1), calls, timing, chatTitle, saved, reply: result.finalText, errors: result.failures }));
        expect.soft(result.failures).toEqual([]);
        expect.soft(calls).toBe(1);
        expect.soft(result.actions).toEqual(["obsidian.create"]);
        expect.soft(result.toolResults?.[0]?.receiptId).toBeTruthy();
        expect.soft(saved).toHaveLength(1);
        const note = saved[0];
        if (!note) continue;
        expect.soft(note.path.split("/").slice(0, -1).join("/")).toBe(folder);
        expect.soft(result.finalText).toContain("garden:/" + note.path);
        expect.soft(note.content).toMatch(/^# [^\n]+\n\n- \[ \] [^\n]+\n$/u);
        if (title) expect.soft(note.content.split("\n")[0]).toBe("# " + title);
        expect.soft(chatTitle).toBe(titleFromTask(note.content.split("\n")[0]!.slice(2)));
        const task = note.content.split("- [ ] ").at(-1)!.toLowerCase();
        for (const term of terms) expect.soft(task).toContain(term);
      }
    }
    const sorted = [...times].sort((a, b) => a - b);
    console.log(JSON.stringify({
      times, underFive: times.filter((ms) => ms < 5000).length,
      median: (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2,
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1),
    }));
    for (const [request, expected] of controls) {
      const budget = createTurnBudget({ signal: new AbortController().signal, maxTools: 0 });
      const route = await routeGlobalRequest({
        request, configured, threadId: "control", turnId: "control", pending: [], queuedInterruption: false,
        inventory: { folders: [], generation: 1, refreshedAt: 1, truncated: false },
        workflows: createWorkflowRegistry().cards, contentRefs: [], sources: [],
        registry: createRegistry([]), gate: createRequestGate(), budget,
      });
      const intent = route.reminder ? "reminder" : route.value.kind === "new" ? route.value.workflowId : route.value.kind;
      console.log(JSON.stringify({ request, intent }));
      expect.soft(expected).toContain(intent);
      expect.soft(budget.snapshot().inferences).toBe(1);
    }
  },
  600_000,
);

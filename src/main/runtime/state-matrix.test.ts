import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { viewPrepared } from "../test-support/prepared";
import { persistCommandReceipt } from "../test-support/receipts";
import { createRegistry } from "../test-support/registry";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { registryForDatabase } from "../capabilities/catalog";
import { createAssetStore } from "../files/asset-store";
import type { invokeAgent } from "../agents/invoke";
import type { routeGlobalRequest } from "../agents/routing";
import { createTurnController } from "./controller";
import { createRequestGate } from "./request-gate";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture(route: typeof routeGlobalRequest, invoke: typeof invokeAgent, realRegistry = false) {
  mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-25-state-matrix-"));
  directories.push(directory);
  mkdirSync(join(directory, "assets"));
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateDatabase(database, VERBO_MIGRATIONS);
  database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','State',1,1)").run();
  const registry = realRegistry
    ? registryForDatabase(database)
    : createRegistry([], { finalize: (value) => persistCommandReceipt(database, value) });
  const events: ChatEvent[] = [];
  const controller = createTurnController({
    database,
    dispatcher: createTurnDispatcher(database),
    retryDelays: [],
    work: (input) =>
      runWorkflowTurn({
        ...input,
        database,
        settings: DEFAULT_CHAT_SETTINGS,
        assets: createAssetStore(database, join(directory, "assets")),
        registry,
        gate: createRequestGate(),
        inventory: { folders: [], truncated: false, generation: 1, refreshedAt: 1 },
        awaitDecision: undefined,
        invoke,
        route,
      }),
  });
  const envelope = {
    threadId: "thread",
    userMessageId: "user-one",
    assistantMessageId: "assistant-one",
    source: "typed" as const,
    admission: "immediate" as const,
    text: "Do the work",
    attachmentIds: [],
  };
  return { database, controller, events, envelope };
}

const asksQuestion =
  (calls: { modules: string[][] }): typeof invokeAgent =>
  async (input) => {
    const view = viewPrepared(input);
    if (view.modelProfileId === "responder") throw new Error("Deterministic fallback");
    calls.modules.push([...view.cts.policy.allowed.modules]);
    const output = {
      findings: ["Part one done."],
      receiptIds: [],
      question: { text: "Continue?", required: true, expected: { type: "boolean" }, binding: "continue" },
    };
    return {
      output: view.outputSchema.parse(output),
      outcome: { stop: "completed", content: JSON.stringify(output), results: [], rounds: 1, toolRequests: 0, removedCount: 0 },
    } as never;
  };

const router =
  (workflowVersion: number): typeof routeGlobalRequest =>
  async (input) =>
    input.request === "yes"
      ? {
          value: { kind: "resume", executionId: input.pending[0]!.id, expectedRevision: input.pending[0]!.revision, answer: true },
          corrections: 0,
        }
      : { value: { kind: "new", workflowId: "commander", workflowVersion }, corrections: 0 };

const resume = (envelope: ReturnType<typeof fixture>["envelope"]): ReturnType<typeof fixture>["envelope"] & { branchAnchor: string } => ({
  ...envelope,
  text: "yes",
  branchAnchor: "assistant-one",
  userMessageId: "user-two",
  assistantMessageId: "assistant-two",
});

describe("composed state scenarios (D-14, retained requirements)", () => {
  it("a saved v1 execution resumes with its exact v1 grants (no inherited web authority) while a new v2 execution gains web", async () => {
    const v1Calls = { modules: [] as string[][] };
    const v1 = fixture(router(1), asksQuestion(v1Calls), true);
    await v1.controller.admitTurn(v1.envelope, (event) => v1.events.push(event)).completion;
    await v1.controller.admitTurn(resume(v1.envelope), (event) => v1.events.push(event)).completion;
    const execution = createWorkflowExecutionStore(v1.database).list("thread")[0]!;
    expect(execution.definitionVersion).toBe(1);
    expect(v1Calls.modules.length).toBe(2);
    for (const modules of v1Calls.modules) {
      expect(modules).toContain("files");
      expect(modules).not.toContain("web");
    }
    const v2Calls = { modules: [] as string[][] };
    const v2 = fixture(router(2), asksQuestion(v2Calls), true);
    await v2.controller.admitTurn(v2.envelope, (event) => v2.events.push(event)).completion;
    expect(v2Calls.modules[0]).toContain("web");
  }, 120_000);

  it("an incompatible or malformed checkpoint is an explicit recoverable error with no silent reset or version rewrite", async () => {
    const calls = { modules: [] as string[][] };
    const incompatible = fixture(router(1), asksQuestion(calls));
    await incompatible.controller.admitTurn(incompatible.envelope, (event) => incompatible.events.push(event)).completion;
    const execution = createWorkflowExecutionStore(incompatible.database).list("thread")[0]!;
    incompatible.database.prepare("UPDATE workflow_executions SET state_schema_version=2 WHERE id=?").run(execution.id);
    const before = incompatible.database.prepare("SELECT * FROM workflow_executions WHERE id=?").get(execution.id);
    const beforeCalls = calls.modules.length;
    await incompatible.controller.admitTurn(resume(incompatible.envelope), (event) => incompatible.events.push(event)).completion;
    const status = incompatible.events
      .filter((event): event is Extract<ChatEvent, { type: "turn_status" }> => event.type === "turn_status")
      .at(-1);
    expect(status?.stop).toBe("failed");
    expect(calls.modules.length).toBe(beforeCalls); // nothing was dispatched
    const after = incompatible.database.prepare("SELECT * FROM workflow_executions WHERE id=?").get(execution.id)!;
    // The execution is held for review (explicitly suspended), never reset, recreated or rewritten to another version.
    expect(after).toMatchObject({ status: "suspended", reason: "version_mismatch" });
    for (const column of [
      "checkpoint_json",
      "definition_version",
      "state_schema_version",
      "parameters_json",
      "targets_json",
      "request_message_id",
    ])
      expect(after[column]).toEqual(before![column]);
    expect(incompatible.database.prepare("SELECT COUNT(*) AS c FROM workflow_executions").get()).toMatchObject({ c: 1 });

    const malformed = fixture(router(1), asksQuestion({ modules: [] }));
    await malformed.controller.admitTurn(malformed.envelope, (event) => malformed.events.push(event)).completion;
    const stored = createWorkflowExecutionStore(malformed.database).list("thread")[0]!;
    malformed.database.prepare("UPDATE workflow_executions SET checkpoint_json='{not json' WHERE id=?").run(stored.id);
    await malformed.controller.admitTurn(resume(malformed.envelope), (event) => malformed.events.push(event)).completion;
    const stopped = malformed.events
      .filter((event): event is Extract<ChatEvent, { type: "turn_status" }> => event.type === "turn_status")
      .at(-1);
    expect(stopped?.stop).toBe("failed");
    expect(
      malformed.database.prepare("SELECT checkpoint_json, definition_version FROM workflow_executions WHERE id=?").get(stored.id),
    ).toEqual({
      checkpoint_json: "{not json",
      definition_version: 1,
    });
  }, 120_000);
});

void z;

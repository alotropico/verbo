import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createAssetStore } from "../files/asset-store";
import type { RoutingInventory } from "../files/routing-inventory";
import { createScopeStore } from "../db/scopes";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { registryForDatabase } from "../capabilities/catalog";
import { aloCallSync } from "../alo/client";
import { captureOllama, type CapturedRequest, type ScriptStep } from "../test-support/ollama-capture";
import { readOwnerProjectSnapshot } from "../files/project-snapshot";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";

const ui = { actor: "ui" as const, threadId: "project-awareness" };

describe("registered-project awareness reaches real routing (R-08 Gate 3)", () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const db of databases.splice(0)) db.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function folder(name: string): string {
    const root = mkdtempSync(join(tmpdir(), `verbo-awareness-${name}-`));
    directories.push(root);
    return root;
  }
  function registerProject(alias: string, path: string): void {
    const added = aloCallSync({ method: "settings.projects.add", context: ui, args: { alias, path } }) as { ok?: boolean };
    expect(added.ok).toBe(true);
  }

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function setup(options: { projectSnapshot?: Parameters<typeof runWorkflowTurn>[0]["projectSnapshot"] } = {}) {
    const directory = folder("fixture");
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Awareness',1,1)").run();
    const registry = registryForDatabase(database);
    const assets = createAssetStore(database, join(directory, "assets"));
    const inventory: RoutingInventory = { folders: [], truncated: false, generation: 1, refreshedAt: 1 };
    const gate = createRequestGate();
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
          assets,
          registry,
          gate,
          inventory,
          awaitDecision: undefined,
          ...(options.projectSnapshot ? { projectSnapshot: options.projectSnapshot } : {}),
        }),
    });
    const envelope = {
      threadId: "thread",
      userMessageId: "user-one",
      assistantMessageId: "assistant-one",
      source: "typed" as const,
      admission: "immediate" as const,
      text: "What projects do you know of ATM?",
      attachmentIds: [],
    };
    const run = async (text: string, script: ScriptStep[], overrides: Partial<typeof envelope> = {}): Promise<CapturedRequest[]> => {
      const capture = captureOllama(script);
      await controller.admitTurn({ ...envelope, ...overrides, text }, (event) => events.push(event)).completion;
      expect(capture.remaining()).toBe(0);
      return capture.requests;
    };
    return { database, run, events, directory };
  }

  const routingTask = (request: CapturedRequest): { registeredProjects: Record<string, unknown> } =>
    JSON.parse(request.body.messages.at(-1)!.content) as { registeredProjects: Record<string, unknown> };

  it("captures registered projects in the real routing request and does not invent a folder target for ATM", async () => {
    const atlas = folder("atlas");
    const nolink = folder("nolink");
    registerProject("Atlas", atlas);
    registerProject("Nolink", nolink);
    // Atlas has read access through an enclosing scope; Nolink is registered without any file access.
    expect(
      createScopeStore(setup().database).apply({
        removeIds: [],
        updates: [],
        additions: [{ alias: "atlas-files", path: atlas, read: true, write: false, defaultSave: false }],
      }).ok,
    ).toBe(true);
    const fixture = setup();
    const requests = await fixture.run("What projects do you know of ATM?", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", targetHint: "ATM" }) } },
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "projects.list", args: {} } }] } },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Atlas", "Nolink"], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "I know Atlas and Nolink." }) } },
    ]);
    const projects = routingTask(requests[0]!).registeredProjects as {
      candidates: { alias: string; effectiveRead: boolean; effectiveWrite: boolean; registered: boolean }[];
      complete: boolean;
      sourceVersion: string;
    };
    expect(projects.candidates.map((candidate) => candidate.alias).sort()).toContain("atlas");
    expect(projects.candidates.find((candidate) => candidate.alias === "atlas")).toMatchObject({
      effectiveRead: true,
      effectiveWrite: false,
      registered: true,
    });
    expect(projects.candidates.find((candidate) => candidate.alias === "nolink")).toMatchObject({
      effectiveRead: false,
      effectiveWrite: false,
      registered: true,
    });
    expect(projects.complete).toBe(true);
    expect(projects.sourceVersion).toMatch(/^[0-9a-f]{24}$/u);
    expect(requests.filter((request) => request.label === "decision.routing")).toHaveLength(2);
    // No invented folder target: the execution started without a target.
    const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
    expect(execution.workflowId).toBe("commander");
    expect(execution.parameters.target).toBeNull();
    expect(fixture.events.some((event) => event.type === "delta" && event.text.includes("Which folder"))).toBe(false);
  }, 60_000);

  it("same-count edits change the owner snapshot version through the real Alo owner", async () => {
    const root = folder("edit");
    registerProject("Edited", root);
    const first = await readOwnerProjectSnapshot();
    expect(first.status).toBe("ok");
    const scopes = createScopeStore(setup().database);
    expect(
      scopes.apply({
        removeIds: [],
        updates: [],
        additions: [{ alias: "edit-scope", path: root, read: true, write: false, defaultSave: false }],
      }).ok,
    ).toBe(true);
    const second = await readOwnerProjectSnapshot();
    const id = scopes.list()[0]!.id;
    expect(
      scopes.apply({
        removeIds: [],
        additions: [],
        updates: [{ id, alias: "edit-scope", read: true, write: true, defaultSave: false, kind: "none" }],
      }).ok,
    ).toBe(true);
    const third = await readOwnerProjectSnapshot();
    if (first.status !== "ok" || second.status !== "ok" || third.status !== "ok") throw new Error("snapshot unavailable");
    expect(new Set([first.sourceVersion, second.sourceVersion, third.sourceVersion]).size).toBe(3);
    expect(first.projects).toHaveLength(second.projects.length);
  }, 60_000);

  it("tells the router discovery is unavailable when the owner snapshot goes stale, and routes truthfully", async () => {
    const fixture = setup({ projectSnapshot: () => ({ status: "stale", code: "stale_state", attempts: 3 }) });
    const requests = await fixture.run("What projects do you know of ATM?", [
      {
        expect: "decision.routing",
        reply: {
          content: JSON.stringify({
            kind: "clarify",
            question: "I could not read your registered projects consistently just now. Please try again.",
          }),
        },
      },
    ]);
    expect(routingTask(requests[0]!).registeredProjects).toEqual({ unavailable: "stale_state" });
    // With no supplied identities, inference cannot return a target hint. It receives the unavailable
    // snapshot and can ask for a retry without creating an execution or guessing a target.
    expect(JSON.stringify(requests[0]!.body.format)).not.toContain('"targetHint"');
    expect(createWorkflowExecutionStore(fixture.database).list("thread")).toHaveLength(0);
    const text = fixture.events
      .filter((event): event is Extract<ChatEvent, { type: "delta" }> => event.type === "delta")
      .map((event) => event.text)
      .join("");
    expect(text).toContain("could not read your registered projects consistently");
  }, 60_000);
});

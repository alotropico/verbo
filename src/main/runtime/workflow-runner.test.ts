import { viewPrepared } from "../test-support/prepared";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ChatEvent } from "../../shared/chat-ipc";
import { executionTraceSchema } from "../../shared/execution-trace";
import { projectExecutionStory } from "../../shared/execution-story";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { GuidanceAssignment } from "../agents/guidance";
import { invokeAgent, type TurnBudget } from "../agents/invoke";
import { withInvocation, activeInvocation } from "../agents/policy";
import { routeGlobalRequest } from "../agents/routing";
import { persistCommandReceipt } from "../test-support/receipts";
import { appendStoredMessage, loadThreadHistory } from "../db/history";
import { VERBO_MIGRATIONS, migrateDatabase } from "../db/migrate";
import { createScopeStore } from "../db/scopes";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { createAssetStore } from "../files/asset-store";
import { createRegistry, type Capability } from "../test-support/registry";
import { createTurnController, type Finalization } from "./controller";
import { createRequestGate } from "./request-gate";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";
import type { ClosingTask } from "./prelimit-closing";
import { liveTurnForThread } from "./turn-session";

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function setup(
  route: typeof routeGlobalRequest,
  invoke: typeof invokeAgent,
  guidance?: () => GuidanceAssignment[],
  capabilities: Capability[] = [],
  durable = false,
  save?: (final: Finalization) => void,
): {
  database: DatabaseSync;
  effects: import("vitest").Mock<() => { action: string; status: "success"; summary: string }>;
  controller: ReturnType<typeof createTurnController>;
  events: ChatEvent[];
  envelope: {
    threadId: string;
    userMessageId: string;
    assistantMessageId: string;
    source: "typed";
    admission: "immediate";
    text: string;
    attachmentIds: never[];
  };
  assets: ReturnType<typeof createAssetStore>;
  directory: string;
  reopen: () => { database: DatabaseSync; controller: ReturnType<typeof createTurnController> };
} {
  const directory = mkdtempSync(join(tmpdir(), "verbo-workflow-test-"));
  directories.push(directory);
  mkdirSync(join(directory, "assets"));
  const databasePath = durable ? join(directory, "verbo.sqlite") : ":memory:";
  let database = new DatabaseSync(databasePath);
  databases.push(database);
  migrateDatabase(database, VERBO_MIGRATIONS);
  database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Workflow',1,1)").run();
  const effects = vi.fn(() => ({
    action: "files.fixture",
    status: "success" as const,
    summary: "Created the requested fixture note.",
  }));
  const registry = createRegistry(
    [
      {
        id: "files.fixture",
        description: "Fixture create",
        kind: "mutation",
        args: z.object({ text: z.string() }).strict(),
        approval: "none",
        example: { text: "test" },
        execute: effects,
      },
      ...capabilities,
    ],
    { finalize: (value) => persistCommandReceipt(database, value) },
  );
  let assets = createAssetStore(database, join(directory, "assets"));
  const events: ChatEvent[] = [];
  const controllerForDatabase = (): ReturnType<typeof createTurnController> =>
    createTurnController({
      database,
      dispatcher: createTurnDispatcher(database),
      retryDelays: [],
      save,
      work: (input) =>
        runWorkflowTurn({
          ...input,
          database,
          settings: DEFAULT_CHAT_SETTINGS,
          assets,
          registry,
          gate: createRequestGate(),
          inventory: {
            folders: [],
            truncated: false,
            generation: 1,
            refreshedAt: 1,
          },
          awaitDecision: undefined,
          invoke,
          route,
          guidance: guidance?.(),
        }),
    });
  const controller = controllerForDatabase();
  const envelope = {
    threadId: "thread",
    userMessageId: "user-one",
    assistantMessageId: "assistant-one",
    source: "typed" as const,
    admission: "immediate" as const,
    text: "Create the fixture",
    attachmentIds: [],
  };
  const reopen = (): { database: DatabaseSync; controller: ReturnType<typeof createTurnController> } => {
    if (!durable) throw new Error("This fixture is not persistent");
    databases.splice(databases.indexOf(database), 1);
    database.close();
    database = new DatabaseSync(databasePath);
    databases.push(database);
    assets = createAssetStore(database, join(directory, "assets"));
    return { database, controller: controllerForDatabase() };
  };
  return { database, effects, controller, events, envelope, assets, directory, reopen };
}

describe("Controller workflow integration", { timeout: 20_000 }, () => {
  it.each([
    { onBranch: true, resolved: true, expected: "retained-vault" },
    { onBranch: false, resolved: true, expected: undefined },
    { onBranch: true, resolved: false, expected: undefined },
  ])(
    "grounds contextual vault routing in a resolved active-branch target ($onBranch/$resolved)",
    async ({ onBranch, resolved, expected }) => {
      let selected: string | undefined = "not-routed";
      const route: typeof routeGlobalRequest = async (input) => {
        selected = input.selectedVaultId;
        return { value: { kind: "clarify", question: "Which vault?" }, corrections: 0 };
      };
      const fixture = setup(route, invokeAgent);
      for (const id of ["prior-assistant", "other-assistant"]) {
        appendStoredMessage(
          fixture.database,
          "thread",
          undefined,
          { id, role: "assistant", content: [{ type: "text", text: "Prepared." }] },
          "complete",
          null,
        );
      }
      const store = createWorkflowExecutionStore(fixture.database);
      const prior = store.create({
        workflowId: "obsidian",
        definitionVersion: 1,
        threadId: "thread",
        branchAnchorId: null,
        requestMessageId: "prior-user",
        parameters: { target: "retained-vault" },
        firstStepId: "prepare",
        targets: resolved ? { vault: { id: "retained-vault", kind: "obsidian" } } : {},
      });
      store.linkTurn({
        executionId: prior.id,
        turnId: "prior-turn",
        userMessageId: "prior-user",
        assistantMessageId: "prior-assistant",
        relation: "start",
      });
      await fixture.controller.admitTurn(
        { ...fixture.envelope, branchAnchor: onBranch ? "prior-assistant" : "other-assistant", text: "Save it there" },
        () => {},
      ).completion;
      expect(selected).toBe(expected);
      expect(fixture.effects).not.toHaveBeenCalled();
    },
  );
  it.each(["entity", "commands"] as const)(
    "rejects an incomplete %s answer through the real controller and persists its warning",
    async (mode) => {
      let generated = 0;
      const invoke: typeof invokeAgent = async (input) => {
        let rounds = 0;
        return invokeAgent({
          ...input,
          model: async () => {
            generated += 1;
            if (input.prepared.agentId === "commander") {
              rounds += 1;
              return rounds === 1
                ? [
                    {
                      message: { tool_calls: [{ function: { name: "actions.invoke", arguments: { name: "files.search", args: {} } } }] },
                      done: true,
                    },
                  ]
                : [{ message: { content: JSON.stringify({ findings: [], receiptIds: [] }) }, done: true }];
            }
            return [
              {
                message: {
                  content: JSON.stringify({
                    body: mode === "entity" ? "There are 3 restaurants." : "https://docs.example.org `tool help`",
                  }),
                },
                done: true,
              },
            ];
          },
        });
      };
      const search: Capability = {
        id: "files.search",
        description: "Fixture lookup",
        kind: "read",
        approval: "none",
        args: z.object({}),
        example: {},
        execute: () => ({
          action: "files.search",
          status: "success",
          summary: "Read the requested inventory.",
          detail: JSON.stringify({
            operation: "enumerate",
            items: [{ path: "vault:/a.md", type: "file", documentRole: "entity", title: "Cafe A" }],
            page: { totalKnown: 2, hasMore: true },
            scan: { complete: true },
          }),
        }),
      };
      const fixture = setup(
        async () => ({ value: { kind: "new", workflowId: "conversational", hints: { target: "note" } }, corrections: 0 }),
        invoke,
        undefined,
        [search],
        true,
      );
      await fixture.controller.admitTurn(
        {
          ...fixture.envelope,
          text: mode === "entity" ? "Count restaurants in my notes" : "Find the docs URL and three commands in my notes",
        },
        (event) => fixture.events.push(event),
      ).completion;
      const reply = fixture.events.flatMap((event) => (event.type === "delta" ? [event.text] : [])).join("");
      expect(reply).toContain(mode === "entity" ? "Verified entity total: 2" : "could not verify all requested fields");
      expect(reply).not.toContain("There are 3 restaurants.");
      expect(generated).toBe(3);
      const stored = loadThreadHistory(fixture.database, "thread").messages.find((item) => item.message.role === "assistant")!.message;
      const parts = z
        .array(z.object({ type: z.string(), name: z.string().optional(), data: z.unknown().optional() }).passthrough())
        .parse(stored.content);
      const story = projectExecutionStory(executionTraceSchema.parse(parts.find((part) => part.name === "execution-trace")?.data));
      expect(story.rows.some((row) => row.label === "Answer check" && row.status === "rejected")).toBe(true);
    },
  );
  it.each([
    { text: "There are 2 projects.", accepted: true },
    { text: "There are 3 projects.", accepted: false },
  ])("checks a standalone Commander reply without repair or presentation ($text)", async ({ text, accepted }) => {
    let rounds = 0;
    const purposes: string[] = [];
    const invoke: typeof invokeAgent = async (input) => {
      purposes.push(input.prepared.purpose);
      return invokeAgent({
        ...input,
        model: async () => {
          rounds++;
          return rounds === 1
            ? [{ message: { tool_calls: [{ function: { name: "invoke", arguments: { name: "files.search", args: {} } } }] }, done: true }]
            : [{ message: { content: text }, done: true }];
        },
      });
    };
    const search: Capability = {
      id: "files.search", description: "Inventory", kind: "read", approval: "none", args: z.object({}), example: {},
      execute: () => ({
        action: "files.search", status: "success", activity: "search", summary: "Found two notes.",
        detail: JSON.stringify({
          operation: "enumerate",
          items: ["A", "B"].map((title) => ({ path: "test:/" + title + ".md", type: "file", title, documentRole: "entity" })),
          page: { totalKnown: 2, hasMore: false }, scan: { complete: true },
        }),
      }),
    };
    const fixture = setup(async () => ({ value: { kind: "new", workflowId: "commander" }, corrections: 0 }), invoke, undefined, [search]);
    await fixture.controller.admitTurn({ ...fixture.envelope, text: "How many projects?" }, (event) => fixture.events.push(event)).completion;
    const reply = fixture.events.flatMap((event) => (event.type === "delta" ? [event.text] : [])).join("");
    expect(rounds).toBe(2);
    expect(purposes).toEqual(["commander"]);
    if (accepted) expect(reply).toBe(text);
    else {
      expect(reply).not.toContain(text);
      expect(reply).toContain("Verified entity total: 2");
    }
    expect(fixture.events).toContainEqual(expect.objectContaining({
      type: "trace_clock", replyProducer: accepted ? "commander" : "controller",
    }));
  });

  it.each([2, 3])("verifies a standalone search without a receipt against the live total (claim %i)", async (count) => {
    const text = "There are " + count + " projects.";
    const invoke: typeof invokeAgent = async () => ({
      output: { findings: ["There are 3 projects."], receiptIds: ["made-up"] },
      directReply: text,
      outcome: { stop: "completed", content: text, results: [{
        action: "files.search", activity: "search", status: "success", summary: "Found two notes.",
        detail: JSON.stringify({
          operation: "enumerate",
          items: ["A", "B"].map((title) => ({ path: "test:/" + title + ".md", type: "file", title, documentRole: "entity" })),
          page: { totalKnown: 2, hasMore: false }, scan: { complete: true },
        }),
      }] },
    } as never);
    const fixture = setup(async () => ({ value: { kind: "new", workflowId: "commander" }, corrections: 0 }), invoke);
    await fixture.controller.admitTurn({ ...fixture.envelope, text: "How many projects?" }, (event) => fixture.events.push(event)).completion;
    const reply = fixture.events.flatMap((event) => event.type === "delta" ? [event.text] : []).join("");
    if (count === 2) expect(reply).toBe(text);
    else {
      expect(reply).not.toContain(text);
      expect(reply).toContain("Verified entity total: 2");
    }
    expect(fixture.events).toContainEqual(expect.objectContaining({
      type: "trace_clock", replyProducer: count === 2 ? "commander" : "controller",
    }));
  });

  it("delivers an exact write receipt without a generative confirmation that can misquote it", async () => {
    const purposes: string[] = [];
    let modelCalls = 0;
    const invoke: typeof invokeAgent = async (input) => {
      purposes.push(input.prepared.purpose);
      return invokeAgent({
        ...input,
        model: async () => {
          modelCalls += 1;
          return modelCalls === 1
            ? [
                {
                  message: {
                    tool_calls: [{ function: { name: "invoke", arguments: { name: "files.literalfixture", args: {} } } }],
                  },
                  done: true,
                },
              ]
            : [{ message: { content: JSON.stringify({ findings: [], receiptIds: [] }) }, done: true }];
        },
      });
    };
    const literal: Capability = {
      id: "files.literalfixture",
      description: "Save literal fixture",
      kind: "mutation",
      approval: "none",
      args: z.object({}).strict(),
      example: {},
      execute: () => ({
        action: "files.literalfixture",
        status: "success",
        summary: "Created the requested note.",
        data: {
          confirmedWrites: [
            { path: "nous:/verbo-command-test.md", content: "Testing note creation.", contentLength: 22, contentSha256: "a".repeat(64) },
          ],
        },
      }),
    };
    const fixture = setup(
      async () => ({ value: { kind: "new", workflowId: "commander" }, corrections: 0 }),
      invoke,
      undefined,
      [literal],
      true,
    );
    fixture.envelope.text = 'Create a note with the exact text "Testing note creation."';
    await fixture.controller.admitTurn(fixture.envelope, (event) => fixture.events.push(event)).completion;
    const reply = fixture.events.flatMap((event) => (event.type === "delta" ? [event.text] : [])).join("");
    expect(reply).toContain("nous:/verbo-command-test.md");
    expect(reply).toContain("Testing note creation.");
    expect(purposes).toEqual(["commander"]);
    expect(fixture.events.some((event) => event.type === "trace_clock" && event.replyProducer === "controller")).toBe(true);
    const storyFromDatabase = (database: DatabaseSync): ReturnType<typeof projectExecutionStory> => {
      const message = loadThreadHistory(database, "thread").messages.find((item) => item.message.role === "assistant")!.message;
      const parts = z
        .array(z.object({ type: z.string(), name: z.string().optional(), data: z.unknown().optional() }).passthrough())
        .parse(message.content);
      return projectExecutionStory(
        executionTraceSchema.parse(parts.find((part) => part.type === "data" && part.name === "execution-trace")?.data),
      );
    };
    const savedStory = storyFromDatabase(fixture.database);
    const reopened = fixture.reopen();
    expect(storyFromDatabase(reopened.database)).toEqual(savedStory);
  });

  it.each(["valid", "invalid", "tools", "timeout", "failed-save", "cancelled", "deadline"] as const)(
    "closes before the hard limit with %s output and admits subsequent work without replay",
    async (mode) => {
      let budget: TurnBudget;
      let saturate = true;
      let closingCalls = 0;
      let ordinaryCalls = 0;
      let failSave = mode === "failed-save";
      let fixture: ReturnType<typeof setup>;
      let firstFinal: Finalization | undefined;
      const closingAbort = new AbortController();
      const sharedAbort = new AbortController();
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeouts = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) =>
          saturate && mode === "timeout" && ms === 45_000
            ? closingAbort.signal
            : saturate && mode === "deadline" && ms === 600_000
              ? sharedAbort.signal
              : originalTimeout(ms),
        );
      const effect = vi.fn(() => {
        if (saturate) while (budget.snapshot().inferences < 14) budget.inference();
        return { action: "files.prelimit_fixture", status: "success" as const, summary: "Read the fixture once." };
      });
      const invoke: typeof invokeAgent = async (input) => {
        budget = input.budget;
        let generation = 0;
        return invokeAgent({
          ...input,
          model: async (_messages, hooks, options) => {
            generation += 1;
            if (input.prepared.purpose === "closing") {
              closingCalls += 1;
              expect(createWorkflowExecutionStore(fixture.database).list("thread")[0]!.status).toBe("running");
              expect(options.tools).toBe(false);
              expect(options.deadlineMs).toBeLessThanOrEqual(45_000);
              expect(activeInvocation()).toMatchObject({
                allowed: { modules: [], actions: [] },
                discoverable: { modules: [], actions: [] },
                exposed: false,
              });
              expect(input.prepared.history).toEqual([]);
              const menu = input.prepared.task as ClosingTask;
              expect(menu.scope.originalPurpose).toBe(fixture.envelope.text);
              if (mode === "cancelled") liveTurnForThread("thread")!.abort.abort();
              if (mode === "deadline") sharedAbort.abort(new DOMException("shared deadline", "TimeoutError"));
              if (mode === "timeout")
                return new Promise((_resolve, reject) => {
                  hooks.signal!.addEventListener("abort", () => reject(hooks.signal!.reason), { once: true });
                  closingAbort.abort(new DOMException("deadline", "TimeoutError"));
                });
              if (mode === "tools")
                return [
                  {
                    message: {
                      tool_calls: [{ function: { name: "actions.invoke", arguments: { name: "files.prelimit_fixture", args: {} } } }],
                    },
                    done: true,
                  },
                ];
              return [
                {
                  message: {
                    content:
                      mode === "invalid"
                        ? '{"text":"Everything completed"}'
                        : JSON.stringify({
                            version: 1,
                            snapshotId: menu.snapshotId,
                            paragraphs: menu.facts.map((fact) => ({ factId: fact.factId, wordingId: "recorded" })),
                          }),
                  },
                  done: true,
                },
              ];
            }
            if (input.prepared.purpose === "responder") return [{ message: { content: '{"text":"Read the fixture once."}' }, done: true }];
            ordinaryCalls += 1;
            return generation === 1
              ? [
                  {
                    message: {
                      tool_calls: [{ function: { name: "invoke", arguments: { name: "files.prelimit_fixture", args: {} } } }],
                    },
                    done: true,
                  },
                ]
              : [{ message: { content: '{"findings":[],"receiptIds":[]}' }, done: true }];
          },
        });
      };
      try {
        fixture = setup(
          async () => ({ value: { kind: "new", workflowId: "commander" }, corrections: 0 }),
          invoke,
          undefined,
          [
            {
              id: "files.prelimit_fixture",
              description: "Read fixture",
              kind: "read",
              approval: "none",
              args: z.object({}),
              example: {},
              execute: effect,
            },
          ],
          false,
          mode === "failed-save"
            ? (final) => {
                firstFinal ??= structuredClone(final);
                if (failSave) throw new Error("disk full");
                appendStoredMessage(fixture.database, final.envelope.threadId, final.envelope.userMessageId, {
                  id: final.envelope.assistantMessageId,
                  role: "assistant",
                  content: final.content,
                });
              }
            : undefined,
        );
        const first = fixture.controller.admitTurn(fixture.envelope, (event) => fixture.events.push(event));
        await first.completion;
        const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
        expect(execution.status).toBe(mode === "cancelled" ? "cancelled" : "failed");
        if (mode !== "cancelled")
          expect(execution.checkpoint.result).toMatchObject({ code: mode === "deadline" ? "turn_deadline" : "prelimit_closed" });
        // A successful read alone does not turn an otherwise failed workflow into partial completion.
        expect(execution.outcome?.status).toBe(mode === "cancelled" ? "cancelled" : "failed");
        expect(closingCalls).toBe(1);
        expect(effect).toHaveBeenCalledTimes(1);
        expect(ordinaryCalls).toBe(1);
        if (mode === "failed-save") {
          expect(fixture.events).toContainEqual(expect.objectContaining({ type: "finalization", state: "failed" }));
          failSave = false;
          expect(
            await fixture.controller.retryFinalization({ turnId: first.turnId, threadId: "thread", assistantMessageId: "assistant-one" }),
          ).toBe(true);
          expect(closingCalls).toBe(1);
          expect(firstFinal!.content).toEqual(loadThreadHistory(fixture.database, "thread").messages.at(-1)!.message.content);
        }
        const text = JSON.stringify(loadThreadHistory(fixture.database, "thread").messages.at(-1)!.message.content);
        expect(text).toContain(mode === "deadline" ? "shared turn deadline" : "overall task completion was not established");
        expect(text).toContain("Read the fixture once.");
        expect(text.includes("Recorded result:")).toBe(mode === "valid" || mode === "failed-save");
        saturate = false;
        await fixture.controller.admitTurn(
          {
            ...fixture.envelope,
            branchAnchor: "assistant-one",
            userMessageId: "user-two",
            assistantMessageId: "assistant-two",
            text: "Read a second fixture",
          },
          () => undefined,
        ).completion;
        expect(effect).toHaveBeenCalledTimes(2);
        expect(closingCalls).toBe(1);
      } finally {
        timeouts.mockRestore();
      }
    },
    60_000,
  );

  it("gives Commander a usable folder root while retaining the selected registration ID", async () => {
    const requests: Parameters<typeof invokeAgent>[0][] = [];
    const invoke: typeof invokeAgent = async (input) => {
      if (viewPrepared(input).modelProfileId === "responder") throw new Error("Use deterministic presentation");
      requests.push(input);
      return {
        output: { findings: ["Listed the folder"], receiptIds: [] },
        outcome: { stop: "completed", content: "", results: [] },
      } as never;
    };
    const fixture = setup(
      async () => ({
        value: { kind: "new", workflowId: "commander", targetHint: "garden" },
        corrections: 0,
      }),
      invoke,
    );
    const saved = createScopeStore(fixture.database).apply({
      removeIds: [],
      updates: [],
      additions: [
        {
          alias: "garden",
          path: fixture.directory,
          read: true,
          write: true,
          defaultSave: false,
          kind: "obsidian",
        },
      ],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    await fixture.controller.admitTurn({ ...fixture.envelope, text: "List folders in garden" }, () => undefined).completion;
    expect(viewPrepared(requests[0]!).value).toMatchObject({ target: { type: "obsidian", root: "garden:/" } });
    expect(viewPrepared(requests[0]!).cts.instructions).not.toContain("Selected folder root");
    expect(viewPrepared(requests[0]!).cts.instructions).not.toContain("projects.list");
    const execution = fixture.database.prepare("SELECT parameters_json FROM workflow_executions LIMIT 1").get();
    expect(JSON.parse(String(execution?.parameters_json)).target).toBe(saved.scopes[0].id);
  });
  it("passes one selected branch history without redundant conversational excerpts", async () => {
    const requests: Parameters<typeof invokeAgent>[0][] = [];
    const invoke: typeof invokeAgent = (input) => {
      requests.push(input);
      return invokeAgent({
        ...input,
        model: async (messages, _hooks, options) => {
          const latest = JSON.parse(messages.at(-1)!.content);
          expect(latest.contentRefs).toEqual([]);
          options.onCompletion?.({ done: true, prompt_eval_count: 55 });
          return [
            {
              done: true,
              message: { content: JSON.stringify({ body: "unique reply" }) },
            },
          ];
        },
      });
    };
    const { controller, envelope, database } = setup(
      async () => ({
        value: { kind: "new", workflowId: "conversational", workflowVersion: 1 },
        corrections: 0,
      }),
      invoke,
    );
    await controller.admitTurn(envelope, () => undefined).completion;
    await controller.admitTurn(
      {
        ...envelope,
        text: "current request",
        branchAnchor: "assistant-one",
        userMessageId: "user-two",
        assistantMessageId: "assistant-two",
      },
      () => undefined,
    ).completion;
    expect(viewPrepared(requests[0]!).history).toEqual([]);
    expect(viewPrepared(requests[1]!).history?.map((message) => message.messageId)).toEqual(["user-one", "assistant-one"]);
    expect(viewPrepared(requests[1]!).history?.some((message) => message.content === "current request")).toBe(false);
    expect(loadThreadHistory(database, "thread").messages).toHaveLength(4);
    await controller.admitTurn(
      {
        ...envelope,
        text: "alternate branch",
        branchAnchor: "user-one",
        userMessageId: "user-alternate",
        assistantMessageId: "assistant-alternate",
      },
      () => undefined,
    ).completion;
    expect(viewPrepared(requests[2]!).history?.map((message) => message.messageId)).toEqual(["user-one"]);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('other','Other',1,1)").run();
    await controller.admitTurn(
      {
        ...envelope,
        threadId: "other",
        text: "other chat",
        userMessageId: "other-user",
        assistantMessageId: "other-assistant",
      },
      () => undefined,
    ).completion;
    expect(viewPrepared(requests[3]!).history).toEqual([]);
  });
  it.each(["write", "edit", "move", "rename", "delete"] as const)(
    "runs the %s Obsidian composition with retained body/identity and truthful unsupported results",
    async (operation) => {
      let originalRef = "";
      const dispatched: { operation: string; args: Record<string, unknown> }[] = [];
      const capabilities = ["read", "create", "edit", "move", "rename", "delete"].map((name): Capability => ({
        id: `obsidian.${name}`,
        description: `Fixture ${name}`,
        kind: name === "read" ? "read" : "mutation",
        approval: "none",
        example: {},
        args: z
          .object({
            vault: z.string(),
            path: z.string().optional(),
            contentRef: z.string().optional(),
            revision: z.string().optional(),
          })
          .strict(),
        execute: (args) => {
          dispatched.push({ operation: name, args });
          return {
            action: `obsidian.${name}`,
            status: ["edit", "delete"].includes(name) ? "not_supported" : "success",
            summary: ["edit", "delete"].includes(name) ? `Fixture ${name} semantics are unsupported.` : `Fixture ${name} verified.`,
            ...(name === "read"
              ? {
                  data: {
                    contentRef: originalRef,
                    path: "Inbox/Exact.md",
                    revision: "a".repeat(64),
                  },
                }
              : {}),
          };
        },
      }));
      const invoked: string[] = [];
      const invoke: typeof invokeAgent = async (input) => {
        if (viewPrepared(input).modelProfileId === "responder") throw new Error("Deterministic fallback");
        invoked.push(viewPrepared(input).agentId);
        const value = viewPrepared(input).value as Record<string, unknown>;
        let output: unknown;
        const results: import("../../shared/action-contract").ActionResult[] = [];
        if (viewPrepared(input).agentId === "decision") output = { kind: "selected", value: operation };
        else if (viewPrepared(input).agentId === "writer") {
          if (operation === "edit") {
            expect(value).toMatchObject({ source: "Original exact note", path: "Inbox/Exact.md" });
            expect(value).not.toHaveProperty("revision");
          }
          output = { body: "Composed fixture body" };
        } else {
          const name = value.operation === "write" ? "create" : String(value.operation);
          if (name === "edit")
            expect(value).toMatchObject({
              path: "Inbox/Exact.md",
              revision: "a".repeat(64),
            });
          if (typeof value.contentRef === "string") expect(fixture.assets.text("thread", value.contentRef)).toBe("Composed fixture body");
          const result = await withInvocation(viewPrepared(input).cts.policy, () =>
            input.registry.invoke(
              `obsidian.${name}`,
              {
                vault: value.target,
                ...(value.path ? { path: value.path } : {}),
                ...(value.revision ? { revision: value.revision } : {}),
                ...(value.contentRef ? { contentRef: value.contentRef } : {}),
              },
              { ...input.context, invocation: viewPrepared(input).cts.policy },
            ),
          );
          results.push(result);
          output = { findings: [], receiptIds: [result.receiptId] };
        }
        return {
          output: viewPrepared(input).outputSchema.parse(output),
          outcome: {
            stop: "completed",
            content: JSON.stringify(output),
            results,
            rounds: 1,
            toolRequests: results.length,
            removedCount: 0,
          },
        };
      };
      const fixture = setup(
        async () => ({
          value: { kind: "new", workflowId: "obsidian", targetHint: "garden" },
          corrections: 0,
        }),
        invoke,
        undefined,
        capabilities,
      );
      mkdirSync(join(fixture.directory, ".obsidian"));
      writeFileSync(join(fixture.directory, ".obsidian", "app.json"), JSON.stringify({ newFileLocation: "root" }));
      expect(
        createScopeStore(fixture.database).apply({
          removeIds: [],
          updates: [],
          additions: [
            {
              alias: "garden",
              path: fixture.directory,
              kind: "obsidian",
              read: true,
              write: true,
              defaultSave: false,
            },
          ],
        }).ok,
      ).toBe(true);
      const original = fixture.assets.put({
        threadId: "thread",
        name: "original.md",
        mediaType: "text/markdown",
        bytes: Buffer.from("Original exact note"),
      });
      if (!original.ok) throw new Error(original.summary);
      originalRef = original.attachment.id;
      // A fresh Alo profile has no default folder. Exercise a fully specified write.
      if (operation === "write") fixture.envelope.text = "Create the fixture note at Exact.md";
      await fixture.controller.admitTurn(fixture.envelope, () => undefined).completion;
      const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
      expect(execution.status).toBe(["edit", "delete"].includes(operation) ? "failed" : "completed");
      expect(execution.outcome?.status, JSON.stringify(execution.outcome)).toBe(
        operation === "edit" ? "partial" : operation === "delete" ? "blocked" : "completed",
      );
      expect(dispatched.map((entry) => entry.operation)).toEqual(
        operation === "edit" ? ["read", "edit"] : [operation === "write" ? "create" : operation],
      );
      if (operation === "edit") expect(dispatched.at(-1)?.args.revision).toBe("a".repeat(64));
      if (operation === "write") expect(dispatched.at(-1)?.args.path).toBe("Exact.md");
      expect(invoked).toEqual(
        operation === "write"
          ? ["decision", "writer", "commander"]
          : operation === "edit"
            ? ["decision", "commander", "writer", "commander"]
            : ["decision", "commander"],
      );
    },
  );
  it.each(["removed", "reassigned", "retargeted"])(
    "blocks continuation when guidance is %s, including another role's assignment",
    async (change) => {
      let assignments: GuidanceAssignment[] = [
        {
          id: "style",
          reference: "work:/style.md",
          scopeId: "work",
          audiences: ["writer"],
          sha256: "a".repeat(64),
        },
      ];
      let calls = 0;
      const invoke: typeof invokeAgent = async (input) => {
        if (viewPrepared(input).modelProfileId === "responder") throw new Error("Fallback");
        calls += 1;
        return {
          output: viewPrepared(input).outputSchema.parse({
            findings: [],
            receiptIds: [],
            question: {
              text: "Continue?",
              required: true,
              expected: { type: "boolean" },
              binding: "continue",
            },
          }),
          outcome: {
            stop: "completed",
            content: "",
            results: [],
            rounds: 1,
            toolRequests: 0,
            removedCount: 0,
          },
        };
      };
      const fixture = setup(
        async (input) =>
          input.request === "yes"
            ? {
                value: {
                  kind: "resume",
                  executionId: input.pending[0]!.id,
                  expectedRevision: input.pending[0]!.revision,
                  answer: true,
                },
                corrections: 0,
              }
            : {
                value: { kind: "new", workflowId: "commander" },
                corrections: 0,
              },
        invoke,
        () => assignments,
      );
      await fixture.controller.admitTurn(fixture.envelope, () => undefined).completion;
      const store = createWorkflowExecutionStore(fixture.database);
      const waiting = store.list("thread")[0]!;
      expect(waiting.status).toBe("awaiting_input");
      assignments =
        change === "removed"
          ? []
          : assignments.map((entry) => ({
              ...entry,
              ...(change === "reassigned" ? { audiences: ["commander" as const] } : { reference: "work:/other.md" }),
            }));
      await fixture.controller.admitTurn(
        {
          ...fixture.envelope,
          text: "yes",
          branchAnchor: "assistant-one",
          userMessageId: "next-user",
          assistantMessageId: "next-assistant",
        },
        () => undefined,
      ).completion;
      expect(calls).toBe(1);
      expect(store.read(waiting.id)?.checkpoint.result).toMatchObject({
        status: "blocked",
        code: "guidance_changed",
      });
    },
  );
  it("delivers one tool-free conversational invocation without a Responder, and retains draft references", async () => {
    const calls: string[] = [];
    const invoke: typeof invokeAgent = async (input) => {
      calls.push(viewPrepared(input).modelProfileId);
      return {
        output: viewPrepared(input).outputSchema.parse({ body: "Hello from conversation" }),
        outcome: {
          stop: "completed",
          content: '{"body":"Hello from conversation"}',
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      };
    };
    const { controller, envelope, database, assets } = setup(
      async () => ({
        value: { kind: "new", workflowId: "conversational", workflowVersion: 1 },
        corrections: 0,
      }),
      invoke,
    );
    await controller.admitTurn(envelope, () => undefined).completion;
    expect(calls).toEqual(["conversational"]);
    const execution = createWorkflowExecutionStore(database).list("thread")[0]!;
    expect(execution.status).toBe("completed");
    const output = execution.checkpoint.outputs.reply as { contentRef: string };
    expect(assets.text("thread", output.contentRef)).toBe("Hello from conversation");
    expect(assets.remove("thread", output.contentRef)).toBe(false);
    expect(JSON.stringify(execution.checkpoint)).not.toContain("Hello from conversation");
    expect(loadThreadHistory(database, "thread").messages.at(-1)?.message.content).toContainEqual({
      type: "text",
      text: "Hello from conversation",
    });
  });

  it("resumes a required answer without repeating an already completed mutation even when the worker asks again", async () => {
    let commanderCalls = 0;
    const commanderQuestions: unknown[] = [];
    const reportedPurposes: unknown[] = [];
    const reportedQuestions: unknown[] = [];
    const invoke: typeof invokeAgent = async (input) => {
      if (viewPrepared(input).modelProfileId === "responder") {
        reportedPurposes.push((viewPrepared(input).value as { purpose?: string }).purpose);
        reportedQuestions.push((viewPrepared(input).value as { answeredQuestion?: string }).answeredQuestion);
        return {
          output: viewPrepared(input).outputSchema.parse({ text: "Saved. Continue with the next part?" }),
          outcome: { stop: "completed", content: "", results: [], rounds: 1, toolRequests: 0, removedCount: 0 },
        };
      }
      commanderCalls += 1;
      commanderQuestions.push((input.prepared.task as { answeredQuestion?: unknown }).answeredQuestion);
      const result = await withInvocation(viewPrepared(input).cts.policy, () =>
        input.registry.invoke("files.fixture", { text: "saved body" }, { ...input.context, invocation: viewPrepared(input).cts.policy }),
      );
      const output = {
        findings: [],
        receiptIds: [result.receiptId!],
        ...{
          question: {
            text: "Continue with the next part?",
            required: true,
            expected: { type: "boolean" },
            binding: "continue",
          },
        },
      };
      return {
        output: viewPrepared(input).outputSchema.parse(output),
        outcome: {
          stop: "completed",
          content: JSON.stringify(output),
          results: [result],
          rounds: 1,
          toolRequests: 1,
          removedCount: 0,
        },
      };
    };
    const route: typeof routeGlobalRequest = async (input) =>
      input.request === "yes"
        ? {
            value: {
              kind: "resume",
              executionId: input.pending[0]!.id,
              expectedRevision: input.pending[0]!.revision,
              answer: true,
            },
            corrections: 0,
          }
        : { value: { kind: "new", workflowId: "commander" }, corrections: 0 };
    const fixture = setup(route, invoke, undefined, [], true);
    const { controller, envelope, database, effects, events } = fixture;
    await controller.admitTurn(envelope, (event) => events.push(event)).completion;
    const waiting = createWorkflowExecutionStore(database).list("thread")[0]!;
    expect(waiting.status).toBe("awaiting_input");
    expect(effects).toHaveBeenCalledTimes(1);
    const firstReceipt = createWorkflowExecutionStore(database).attempts(waiting.id)[0]?.receipt_id;
    // Drop the app database connection, controller, dispatcher and asset-store instances before answering.
    // The next admission must recover its purpose and completed receipt from persistent owners alone.
    const restarted = fixture.reopen();
    restarted.controller.recoverFinalizations();
    await restarted.controller.admitTurn(
      {
        ...envelope,
        text: "yes",
        branchAnchor: "assistant-one",
        userMessageId: "user-two",
        assistantMessageId: "assistant-two",
      },
      (event) => events.push(event),
    ).completion;
    const finished = createWorkflowExecutionStore(restarted.database).read(waiting.id)!;
    expect(finished.status).toBe("completed");
    expect(commanderCalls).toBe(2);
    expect(commanderQuestions).toEqual([undefined, { text: "Continue with the next part?", binding: "continue" }]);
    expect(effects).toHaveBeenCalledTimes(1);
    expect(createWorkflowExecutionStore(restarted.database).attempts(waiting.id)).toHaveLength(1);
    expect(createWorkflowExecutionStore(restarted.database).attempts(waiting.id)[0]?.receipt_id).toBe(firstReceipt);
    expect(finished.outcome?.receiptIds).toContain(firstReceipt);
    expect(loadThreadHistory(restarted.database, "thread").messages.filter((item) => item.message.role === "assistant")).toHaveLength(2);
    expect(finished.outcome?.requestMessageId).toBe(envelope.userMessageId);
    // The host presents both the required question and the retained receipt.
    expect(reportedQuestions).toEqual([]);
    expect(reportedPurposes).toEqual([]);
    expect(JSON.stringify(loadThreadHistory(restarted.database, "thread").messages[1]?.message.content))
      .toContain("Continue with the next part?");
    expect(JSON.stringify(loadThreadHistory(restarted.database, "thread").messages.at(-1)?.message.content)).not.toContain(
      "Continue with the next part?",
    );
  });

  it("suspends preexisting pending work when a queued yes is promoted, without binding it as an answer", async () => {
    const invoke: typeof invokeAgent = async (input) => {
      if (viewPrepared(input).modelProfileId === "responder") throw new Error("Fallback");
      if (viewPrepared(input).agentId === "conversational")
        return {
          output: viewPrepared(input).outputSchema.parse({ body: "Queued interruption" }),
          outcome: {
            stop: "completed",
            content: "",
            results: [],
            rounds: 1,
            toolRequests: 0,
            removedCount: 0,
          },
        };
      return {
        output: viewPrepared(input).outputSchema.parse({
          findings: [],
          receiptIds: [],
          question: {
            text: "Ready?",
            required: true,
            expected: { type: "boolean" },
            binding: "ready",
          },
        }),
        outcome: {
          stop: "completed",
          content: "",
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      };
    };
    const route: typeof routeGlobalRequest = async (input) => {
      if (input.request === "yes") {
        expect(input.queuedInterruption).toBe(true);
        expect(input.pending[0]?.status).toBe("suspended");
        return {
          value: { kind: "new", workflowId: "conversational", workflowVersion: 1 },
          corrections: 0,
        };
      }
      return {
        value: { kind: "new", workflowId: "commander" },
        corrections: 0,
      };
    };
    const { controller, envelope, database } = setup(route, invoke);
    await controller.admitTurn(envelope, () => undefined).completion;
    const first = createWorkflowExecutionStore(database).list("thread")[0]!;
    await controller.admitTurn(
      {
        ...envelope,
        admission: "promoted",
        text: "yes",
        userMessageId: "queued-yes",
        assistantMessageId: "second",
        branchAnchor: "assistant-one",
      },
      () => undefined,
    ).completion;
    expect(createWorkflowExecutionStore(database).read(first.id)).toMatchObject({
      status: "suspended",
      reason: "queued_interruption",
      parameters: { target: null },
    });
    expect(createWorkflowExecutionStore(database).read(first.id)?.parameters.answers).toBeUndefined();
  });

  it("revalidates a removed or revoked target on resume without dispatching or replaying", async () => {
    let runs = 0;
    const run = async (
      mutate: (id: string, store: ReturnType<typeof createScopeStore>) => void,
    ): Promise<{ commanderCalls: number; status: string; question: string | undefined; effects: number }> => {
      let commanderCalls = 0;
      const invoke: typeof invokeAgent = async (input) => {
        if (viewPrepared(input).modelProfileId === "responder") throw new Error("Deterministic fallback");
        commanderCalls += 1;
        const result = await withInvocation(viewPrepared(input).cts.policy, () =>
          input.registry.invoke("files.fixture", { text: "saved" }, { ...input.context, invocation: viewPrepared(input).cts.policy }),
        );
        const output = {
          findings: [],
          receiptIds: [result.receiptId!],
          question: { text: "Continue?", required: true, expected: { type: "boolean" }, binding: "continue" },
        };
        return {
          output: viewPrepared(input).outputSchema.parse(output),
          outcome: { stop: "completed", content: JSON.stringify(output), results: [result], rounds: 1, toolRequests: 1, removedCount: 0 },
        };
      };
      let scopeId = "";
      const route: typeof routeGlobalRequest = async (input) =>
        input.request === "yes"
          ? {
              value: { kind: "resume", executionId: input.pending[0]!.id, expectedRevision: input.pending[0]!.revision, answer: true },
              corrections: 0,
            }
          : { value: { kind: "new", workflowId: "commander", targetHint: scopeId }, corrections: 0 };
      const { controller, envelope, database, effects, directory } = setup(route, invoke);
      const store = createScopeStore(database);
      const alias = `work${(runs += 1)}`;
      const saved = store.apply({
        removeIds: [],
        updates: [],
        additions: [{ alias, path: directory, read: true, write: true, defaultSave: false }],
      });
      if (!saved.ok) throw new Error(saved.summary);
      scopeId = saved.scopes.find((scope) => scope.aliases.includes(alias))!.id;
      await controller.admitTurn(envelope, () => undefined).completion;
      const waiting = createWorkflowExecutionStore(database).list("thread")[0]!;
      expect(waiting.status).toBe("awaiting_input");
      expect(commanderCalls).toBe(1);
      mutate(scopeId, store);
      await controller.admitTurn(
        { ...envelope, text: "yes", branchAnchor: "assistant-one", userMessageId: "user-two", assistantMessageId: "assistant-two" },
        () => undefined,
      ).completion;
      const after = createWorkflowExecutionStore(database).read(waiting.id)!;
      return { commanderCalls, status: after.status, question: after.question?.text, effects: effects.mock.calls.length };
    };
    // Positive control: an untouched target resumes and completes.
    const control = await run(() => undefined);
    expect(control.status).toBe("completed");
    expect(control.commanderCalls).toBe(2);
    // Deleted registration: explicit re-selection is required; Commander is not re-invoked and the effect is not repeated.
    const removed = await run((id, store) => void store.apply({ removeIds: [id], updates: [], additions: [] }));
    expect(removed.status).toBe("awaiting_input");
    expect(removed.question).toContain("No available target matches");
    expect(removed.commanderCalls).toBe(1);
    expect(removed.effects).toBe(1);
    // Revoked write: identity or permissions changed, so the user must choose again.
    const revoked = await run((id, store) => {
      const applied = store.apply({
        removeIds: [],
        additions: [],
        updates: [{ id, alias: `work${runs}`, read: true, write: false, defaultSave: false, kind: "none" }],
      });
      if (!applied.ok) throw new Error(applied.summary);
      expect(store.list().find((scope) => scope.id === id)?.write).toBe(false);
    });
    expect(revoked.status).toBe("awaiting_input");
    expect(revoked.question).toContain("identity or permissions changed");
    expect(revoked.commanderCalls).toBe(1);
    expect(revoked.effects).toBe(1);
  }, 120_000);

  it("reports the original stored purpose on a continuation and excludes foreign-branch data", async () => {
    const invocations: { task: unknown; history: unknown; role: string }[] = [];
    const invoke: typeof invokeAgent = async (input) => {
      const first = invocations.length === 0;
      invocations.push({ task: input.prepared.task, history: input.prepared.history, role: input.prepared.modelProfileId });
      const output = first
        ? {
            findings: ["Listed gadgets"],
            receiptIds: [],
            question: { text: "Continue?", required: true, expected: { type: "boolean" }, binding: "continue" },
          }
        : { findings: ["Listed gadgets"], receiptIds: [] };
      return {
        output: viewPrepared(input).outputSchema.parse(output),
        outcome: { stop: "completed", content: JSON.stringify(output), results: [], rounds: 1, toolRequests: 0, removedCount: 0 },
      };
    };
    const route: typeof routeGlobalRequest = async (input) =>
      input.request === "yes"
        ? {
            value: { kind: "resume", executionId: input.pending[0]!.id, expectedRevision: input.pending[0]!.revision, answer: true },
            corrections: 0,
          }
        : { value: { kind: "new", workflowId: "commander" }, corrections: 0 };
    const { controller, envelope, database, events } = setup(route, invoke);
    await controller.admitTurn({ ...envelope, text: "List my gadgets" }, (event) => events.push(event)).completion;
    expect(invocations.map((input) => input.role)).toEqual(["commander"]);
    expect(events).not.toContainEqual(expect.objectContaining({ type: "trace_clock", replyProducer: "responder" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "trace_clock", replyProducer: "controller" }));
    const stored = loadThreadHistory(database, "thread").messages.at(-1)!.message;
    const parts = z
      .array(z.object({ type: z.string(), name: z.string().optional(), data: z.unknown().optional() }).passthrough())
      .parse(stored.content);
    const savedTrace = executionTraceSchema.parse(parts.find((part) => part.name === "execution-trace")?.data);
    expect(savedTrace.nodes.find((entry) => entry.kind === "reply")?.correlation).toMatchObject({
      agentId: "controller",
    });
    // A message on a different branch must never reach the resumed model.
    appendStoredMessage(database, "thread", undefined, {
      id: "foreign-user",
      role: "user",
      content: [{ type: "text", text: "FOREIGN_BRANCH_MARKER" }],
    });
    await controller.admitTurn(
      { ...envelope, text: "yes", branchAnchor: "assistant-one", userMessageId: "user-two", assistantMessageId: "assistant-two" },
      () => undefined,
    ).completion;
    expect(invocations.map((input) => input.role)).toEqual(["commander", "commander"]);
    expect(invocations[1]?.task).toMatchObject({ request: "List my gadgets", answeredQuestion: { binding: "continue" } });
    expect(JSON.stringify(invocations[1])).not.toContain("FOREIGN_BRANCH_MARKER");
  }, 60_000);

  const runReadOnlyQuestion = async (
    text: string,
    result: Record<string, unknown> = {
      action: "environment.platform",
      status: "success",
      summary: "Windows",
      receiptId: "receipt-read",
      activity: "read",
    },
    questionText = "Would you like to explore more?",
  ): Promise<string | undefined> => {
    const invoke: typeof invokeAgent = async (input) => {
      if (viewPrepared(input).modelProfileId === "responder") throw new Error("Deterministic fallback");
      const output = {
        findings: ["The fixture platform is Windows."],
        receiptIds: ["receipt-read"],
        question: { text: questionText, required: true, expected: { type: "boolean" }, binding: "explore" },
      };
      return {
        output: viewPrepared(input).outputSchema.parse(output),
        outcome: {
          stop: "completed",
          content: JSON.stringify(output),
          results: [result],
          rounds: 1,
          toolRequests: 1,
          removedCount: 0,
        },
      } as never;
    };
    const route: typeof routeGlobalRequest = async () => ({ value: { kind: "new", workflowId: "commander" }, corrections: 0 });
    const { controller, envelope, database } = setup(route, invoke);
    await controller.admitTurn({ ...envelope, text }, () => undefined).completion;
    return createWorkflowExecutionStore(database).list("thread")[0]?.status;
  };
  it("preserves receipt and required-input boundaries for multilingual offers and factual confirmations", async () => {
    const run = runReadOnlyQuestion;
    expect(await run("Report the platform and explain its architecture.", undefined, "Is the provided explanation accurate?")).toBe(
      "completed",
    );
    expect(await run("Report the platform and ask me to confirm its accuracy.", undefined, "Is the provided explanation accurate?")).toBe(
      "awaiting_input",
    );
    const portugueseOffer = "Deseja que eu liste os outros arquivos ou projetos registrados neste escopo para mais informações?";
    expect(await run("Leia facts.md e informe a palavra secreta.", undefined, portugueseOffer)).toBe("completed");
    expect(await run("Leia facts.md e faça uma pergunta obrigatória.", undefined, portugueseOffer)).toBe("awaiting_input");
    expect(
      await run(
        "Leia facts.md.",
        { action: "files.read", status: "error", summary: "Missing path.", receiptId: "read-error", activity: "read" },
        portugueseOffer,
      ),
    ).toBe("awaiting_input");
  }, 60_000);

  it("does not hold a finished read-only request open for an offer the user never asked for, but keeps a requested question", async () => {
    const run = runReadOnlyQuestion;
    expect(await run("Report which platform this machine runs")).toBe("completed");
    const stopped = {
      action: "web.search",
      status: "error",
      code: "web_stopped",
      summary: "Web search is stopped.",
      receiptId: "receipt-read",
    };
    expect(await run("Search the web for Verbo documentation", stopped)).toBe("failed");
    expect(await run("Search the web for Verbo documentation", { ...stopped, code: "duplicate_feedback" })).toBe("completed");
    expect(await run("Search the web, then ask me a yes/no question", stopped)).toBe("failed");
    expect(await run("Report the platform, then ask me a yes/no question about exploring")).toBe("awaiting_input");
    const question = "Would you like me to search for more specific Verbo documentation topics?";
    const request = "Search the web for Verbo documentation and show me every result, including the next page.";
    const lastPage = {
      action: "web.next",
      status: "success",
      activity: "search",
      summary: "Returned the last cached page.",
      receiptId: "receipt-read",
      data: { results: [], hasMore: false },
    };
    expect(await run(request, lastPage, question)).toBe("completed");
    expect(await run(request + " Then ask me a yes/no question.", lastPage, question)).toBe("awaiting_input");
    expect(await run(request, { ...lastPage, data: { results: [], hasMore: true } }, question)).toBe("awaiting_input");
  }, 60_000);
});

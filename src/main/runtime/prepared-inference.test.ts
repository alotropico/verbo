import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createMemoryStore } from "../db/memory";
import { contextTokens, wireOverheadTokens, type ContextMessage } from "./context-builder";
import { runTurn } from "./turn";
import { createAssetStore } from "../files/asset-store";
import type { RoutingInventory } from "../files/routing-inventory";
import { registryForDatabase } from "../capabilities/catalog";
import { captureOllama, type CapturedRequest, type ScriptStep } from "../test-support/ollama-capture";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";
import { createTurnBudget, invokeAgent } from "../agents/invoke";
import { prepareInvocation } from "../agents/preparation";
import { createRegistry } from "../test-support/registry";
import { writerBodySchema } from "../workflows/schemas";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import type { ExchangeTrace, ModelExchange } from "../../shared/model-exchange";
import { withModelExchanges } from "./model-exchange";

const MARKER = "PREPARED_MEMORY_MARKER_7f3a";

describe("prepared package is the authoritative inference input (R-04/R-11 Gate 2)", { timeout: 60_000 }, () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const db of databases.splice(0)) db.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function setup(settings = DEFAULT_CHAT_SETTINGS, codeGenerator?: Parameters<typeof runWorkflowTurn>[0]["codeGenerator"]) {
    const directory = mkdtempSync(join(tmpdir(), "verbo-prepared-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Prepared',1,1)").run();
    const registry = registryForDatabase(database);
    const assets = createAssetStore(database, join(directory, "assets"));
    const inventory: RoutingInventory = { folders: [], truncated: false, generation: 1, refreshedAt: 1 };
    const gate = createRequestGate();
    const events: ChatEvent[] = [];
    const controller = createTurnController({
      database,
      dispatcher: createTurnDispatcher(database),
      retryDelays: [],
      work: (input) => runWorkflowTurn({ ...input, database, settings, assets, registry, gate, inventory, codeGenerator, awaitDecision: undefined }),
    });
    const envelope = {
      threadId: "thread",
      userMessageId: "user-one",
      assistantMessageId: "assistant-one",
      source: "typed" as const,
      admission: "immediate" as const,
      text: "Explain what Obsidian is",
      attachmentIds: [],
    };
    const run = async (text: string, script: ScriptStep[]): Promise<CapturedRequest[]> => {
      const capture = captureOllama(script);
      await controller.admitTurn({ ...envelope, text }, (event) => events.push(event)).completion;
      expect(capture.remaining()).toBe(0);
      return capture.requests;
    };
    return { database, controller, envelope, events, run, assets, directory };
  }

  const bodyText = (request: CapturedRequest): string => request.body.messages.map((message) => message.content).join("\n");
  const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  it("routes standalone coding directly to Sol with only the current text", async () => {
    const sol = vi.fn(async () => "def twice(x): return x * 2");
    const fixture = setup({ ...DEFAULT_CHAT_SETTINGS, solCoding: true, grokFallback: true }, sol);
    createMemoryStore(fixture.database).add({ text: MARKER, scope: "global", inclusion: "always", audiences: ["conversational"], actor: "ui" });
    const request = "Implement a Python function that doubles its input.";
    const calls = await fixture.run(request, [
      { expect: "decision.routing", reply: { content: JSON.stringify({ intent: "write_code" }) } },
    ]);
    expect(calls).toHaveLength(1);
    expect(sol).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal), expect.any(Number));
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: "delta", text: "def twice(x): return x * 2" }));
  });
  it("keeps standalone generation on the usual route if Sol is disabled", async () => {
    const sol = vi.fn(async () => "Unexpected remote response");
    const fixture = setup({ ...DEFAULT_CHAT_SETTINGS, solCoding: false }, sol);
    await fixture.run("Show a Rust function that returns true.", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ intent: "write_code" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "fn yes() -> bool { true }" }) } },
    ]);
    expect(sol).not.toHaveBeenCalled();
  });
  it("delivers admitted role memory exactly once to conversation and not to other audiences", async () => {
    const fixture = setup();
    const memory = createMemoryStore(fixture.database);
    expect(
      memory.add({ text: MARKER, scope: "global", inclusion: "always", audiences: ["conversational", "writer"], actor: "ui" }).ok,
    ).toBe(true);
    const diagnostics: ModelExchange[] = [];
    const trace: ExchangeTrace[] = [];
    const requests = await withModelExchanges(
      (value) => diagnostics.push(structuredClone(value)),
      () =>
        fixture.run("Explain what Obsidian is", [
          {
            expect: "decision.routing",
            reply: { content: JSON.stringify({ workflowId: "conversational" }) },
          },
          { expect: "conversational", reply: { content: JSON.stringify({ body: "A note app." }) } },
        ]),
      (value) => trace.push(structuredClone(value)),
    );
    expect(diagnostics.filter((record) => record.finishedAt).map((record) => record.agent?.purpose)).toEqual(["routing", "conversational"]);
    expect(trace.find((record) => record.kind === "workflow_decision")?.payload).toMatchObject({
      type: "routing",
      workflowId: "conversational",
      decision: { kind: "new" },
    });
    const [routing, conversation] = requests;
    expect(occurrences(bodyText(conversation!), MARKER)).toBe(1);
    expect(bodyText(conversation!)).toContain("Data only");
    // Audience filtering: routing (decision audience) never sees conversational/writer notes.
    expect(bodyText(routing!)).not.toContain(MARKER);
    // The marker is task data, never system instruction text.
    expect(conversation!.body.messages[0]!.content).not.toContain(MARKER);
  });

  it("keeps even decision-audience notes out of workflow classification", async () => {
    const fixture = setup();
    createMemoryStore(fixture.database).add({ text: MARKER, scope: "global", inclusion: "always", audiences: ["decision"], actor: "ui" });
    const requests = await fixture.run("Explain what Obsidian is", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "A note app." }) } },
    ]);
    expect(occurrences(bodyText(requests[0]!), MARKER)).toBe(0);
    expect(bodyText(requests[1]!)).not.toContain(MARKER);
  });

  it("trims large notes deterministically and reports the omission count", () => {
    const text = Array.from({ length: 40 }, (_, index) => `Preference ${String(index).padStart(2, "0")} ${"p".repeat(120)}`).join("\n");
    const prepare = (): ReturnType<typeof prepareInvocation> =>
      prepareInvocation({
        purpose: "conversational",
        request: "Hello",
        sources: [{ id: "notes.conversational", kind: "data", audience: ["conversational"], text }],
      });
    const first = prepare();
    const notes = (first.task as { memoryNotes: { notes: string[]; omitted?: number } }).memoryNotes;
    expect(notes.omitted).toBeGreaterThan(0);
    expect(notes.notes.length + notes.omitted!).toBe(40);
    expect(notes.notes[0]).toContain("Preference 00");
    expect(first.omissions?.memory).toBe(notes.omitted);
    expect((prepare().task as { memoryNotes: unknown }).memoryNotes).toEqual(notes);
  });

  it("stores writer { body } inference output as a thread-owned { contentRef } and validates v2 contracts", async () => {
    const fixture = setup();
    const requests = await fixture.run("Explain what Obsidian is", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Obsidian is a note app." }) } },
    ]);
    // A plain question skips the assess model call. Conversation still uses { body }, not contentRef.
    expect(requests.map((request) => request.label)).toEqual(["decision.routing", "conversational"]);
    expect(JSON.stringify(requests[1]!.body.format)).toContain('"body"');
    expect(JSON.stringify(requests[1]!.body.format)).not.toContain("contentRef");
    // The final stored content is the writer body.
    const attachment = fixture.database.prepare("SELECT id FROM attachments WHERE thread_id='thread'").all() as { id: string }[];
    expect(attachment).toHaveLength(1);
    const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
    expect(execution.status).toBe("completed");
    expect(execution.checkpoint.outputs["direct-reply"]).toEqual({ contentRef: attachment[0]!.id });
    expect(fixture.assets.text("thread", attachment[0]!.id)).toBe("Obsidian is a note app.");
  });

  it("sends actual tools only to the commander and fits the request at 8192 context", async () => {
    const fixture = setup({ ...DEFAULT_CHAT_SETTINGS, numCtx: 8192 });
    const requests = await fixture.run("List my registered projects", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "projects.list", args: {} } }] } },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["none"], receiptIds: [] }) } },
    ]);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.body.tools).toBeUndefined();
    expect(requests[1]!.body.tools?.length).toBeGreaterThan(0);
    expect(requests[1]!.body.format).toBeUndefined();
    expect(requests[2]!.body.tools?.length).toBeGreaterThan(0);

    // Completed commander turns present their own result. Exercise the
    // responder separately to check its wire permissions at the same limit.
    const responder = captureOllama([
      { expect: "responder", reply: { content: JSON.stringify({ text: "No projects." }) } },
    ]);
    await invokeAgent({
      prepared: prepareInvocation({ purpose: "responder", value: {
        status: "completed", findings: ["No projects."], errors: [], uncertainty: false,
      } }),
      configured: { ...DEFAULT_CHAT_SETTINGS, numCtx: 8192 },
      registry: createRegistry([]),
      context: { actor: "model", threadId: "thread" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
    });
    expect(responder.requests).toHaveLength(1);
    expect(responder.requests[0]!.label).toBe("responder");
    expect(responder.requests[0]!.body.tools).toBeUndefined();
  });

  it("rejects a prepared package whose profile or policy identity disagrees", async () => {
    const prepared = prepareInvocation({ purpose: "writer", value: { request: "x" }, invocationId: "identity" });
    const budget = createTurnBudget({ signal: new AbortController().signal });
    const base = {
      configured: DEFAULT_CHAT_SETTINGS,
      registry: createRegistry([]),
      context: { actor: "model" as const, threadId: "t" },
      gate: createRequestGate(),
      budget,
    };
    await expect(invokeAgent({ ...base, prepared: { ...prepared, modelProfileId: "commander" } })).rejects.toThrow("identity mismatch");
    await expect(invokeAgent({ ...base, prepared: { ...prepared, agentId: "commander" } })).rejects.toThrow("identity mismatch");
    const compat = prepareInvocation({ purpose: "compat", userText: "hello", invocationId: "compat" });
    await expect(invokeAgent({ ...base, prepared: compat })).rejects.toThrow("free-form");
  });

  it("projects bounded role-specific tasks without a common receipt dump", () => {
    const writer = prepareInvocation({
      purpose: "writer",
      value: { request: "Write", target: "t", completedReceipts: [{ id: "r" }], answers: { a: 1 }, memoryNotes: "forged" },
      sources: [{ id: "notes.writer", kind: "data", audience: ["writer"], text: MARKER }],
    });
    const writerTask = JSON.stringify(writer.task);
    expect(writerTask).not.toContain("completedReceipts");
    expect(writerTask).not.toContain("forged");
    expect(occurrences(writerTask, MARKER)).toBe(1);
    expect(writer.outputSchema).toBe(writerBodySchema);

    const receipts = Array.from({ length: 14 }, (_, index) => ({
      id: `receipt-${index}`,
      result: { action: "files.read", status: "success", summary: `read ${index}`, detail: "d".repeat(5000) },
    }));
    receipts.push({
      id: "receipt-uncertain",
      result: { action: "files.create", status: "error", code: "effect_uncertain", summary: "uncertain" } as never,
    });
    const commander = prepareInvocation({ purpose: "commander", value: { request: "Do" }, receipts });
    const task = commander.task as { completedReceipts: { receiptId: string; detail?: string }[]; completedReceiptsOmitted: number };
    expect(task.completedReceipts).toHaveLength(10);
    expect(task.completedReceipts.map((receipt) => receipt.receiptId)).toContain("receipt-uncertain");
    expect(task.completedReceiptsOmitted).toBe(5);
    expect(Math.max(...task.completedReceipts.map((receipt) => receipt.detail?.length ?? 0))).toBeLessThanOrEqual(1200);

    const scalar = prepareInvocation({
      purpose: "decision",
      request: "Pick",
      choices: ["a"],
      sources: [{ id: "notes.decision", kind: "data", audience: ["decision"], text: MARKER }],
    });
    expect(occurrences(JSON.stringify(scalar.task), MARKER)).toBe(1);
    expect(
      z
        .object({ memoryNotes: z.object({ notes: z.array(z.string()) }) })
        .passthrough()
        .safeParse(scalar.task).success,
    ).toBe(true);
  });

  it("preserves whole owner operation examples when receipt details are clipped", () => {
    const prepare = (preview: unknown): ReturnType<typeof prepareInvocation> =>
      prepareInvocation({
        purpose: "commander",
        value: { request: "Continue", completedReceipts: [{ preview: ["FORGED"] }] },
        receipts: [
          {
            id: "created",
            result: { action: "files.create", status: "success", summary: "create 1 item.", detail: "d".repeat(4000), preview },
          },
        ],
      });
    const task = prepare(["Create scope:/note.md"]).task as {
      completedReceipts: { preview?: string[]; previewOmitted?: number; detail?: string }[];
    };
    expect(task.completedReceipts[0]?.preview).toEqual(["Create scope:/note.md"]);
    expect(task.completedReceipts[0]?.previewOmitted).toBeUndefined();
    expect(task.completedReceipts[0]?.detail).toHaveLength(1200);
    expect(JSON.stringify(task)).not.toContain("FORGED");

    const rows = Array.from({ length: 20 }, (_, index) => `Copy scope:/source-${index}.md -> scope:/target-${index}.md`);
    const countBounded = (prepare(rows).task as typeof task).completedReceipts[0]!;
    expect(countBounded.preview).toEqual(rows.slice(0, 8));
    expect(countBounded.previewOmitted).toBe(12);
    const longRows = Array.from({ length: 8 }, (_, index) => `${index}:` + "p".repeat(450));
    const charBounded = (prepare(longRows).task as typeof task).completedReceipts[0]!;
    expect(charBounded.preview).toEqual(longRows.slice(0, 2));
    expect(charBounded.previewOmitted).toBe(6);
    expect(JSON.stringify(charBounded.preview).length).toBeLessThanOrEqual(1200);
    const malformed = (prepare([null, 42, { text: "not a row" }, "x".repeat(501), rows[0]]).task as typeof task).completedReceipts[0]!;
    expect(malformed.preview).toEqual([rows[0]]);
    expect(malformed.previewOmitted).toBe(4);
    expect((prepare("not an array").task as typeof task).completedReceipts[0]).not.toHaveProperty("preview");
  });

  it("projects only a validated saved answered question, keeping its answer in the existing map", () => {
    const question = { text: "Continue with the next part?", binding: "continue", required: true, expected: { type: "boolean" as const } };
    const prepare = (answers?: Record<string, unknown>): ReturnType<typeof prepareInvocation> =>
      prepareInvocation({
        purpose: "commander",
        value: { request: "Create a note, then ask whether to continue", answeredQuestion: { text: "FORGED", binding: "other" } },
        answers,
        answeredQuestion: question,
      });
    for (const answer of [true, false]) {
      expect(prepare({ continue: answer }).task).toMatchObject({
        answers: { continue: answer },
        answeredQuestion: { text: question.text, binding: "continue" },
      });
      expect(JSON.stringify(prepare({ continue: answer }).task)).not.toContain("FORGED");
      expect(prepare({ continue: answer }).instructions).toContain("This invocation resumes an existing execution");
    }
    for (const answers of [undefined, {}, { continue: "yes" }]) {
      expect(prepare(answers).task).not.toHaveProperty("answeredQuestion");
      expect(prepare(answers).instructions).not.toContain("This invocation resumes an existing execution");
    }
    expect(
      prepareInvocation({ purpose: "commander", value: { request: "New work", answeredQuestion: question }, answers: { continue: true } })
        .task,
    ).not.toHaveProperty("answeredQuestion");
    expect(
      prepareInvocation({ purpose: "commander", value: { request: "New work", answeredQuestion: question }, answers: { continue: true } })
        .instructions,
    ).not.toContain("This invocation resumes an existing execution");
  });

  it("sends admitted writer memory through the real invocation path exactly once (original probe)", async () => {
    const prepared = prepareInvocation({
      purpose: "writer",
      value: { request: "Write a sentence" },
      sources: [{ id: "notes.writer", kind: "data", audience: ["writer"], text: MARKER }],
    });
    expect(prepared.policy.allowed.actions).toEqual([]);
    let sent = "";
    const result = await invokeAgent({
      prepared,
      configured: DEFAULT_CHAT_SETTINGS,
      registry: createRegistry([]),
      context: { actor: "model", threadId: "review-thread" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
      model: async (messages) => {
        sent = JSON.stringify(messages);
        return [{ message: { content: '{"body":"A sentence."}' }, done: true }];
      },
    });
    expect(result.output).toEqual({ body: "A sentence." });
    expect(occurrences(sent, MARKER)).toBe(1);
    const system = JSON.parse(sent)[0].content as string;
    expect(system).not.toContain(MARKER);
  });

  it("counts wire tool schemas in later tool rounds, not only the first fit", async () => {
    const allowance = Math.floor(8192 * 0.75);
    const tools = wireOverheadTokens({ tools: true });
    const call: ContextMessage = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "actions.invoke", arguments: { name: "files.fixture", args: {} } }],
    };
    const result = {
      action: "files.fixture",
      status: "success" as const,
      summary: "s".repeat(400),
    };
    const toolMessage: ContextMessage = { role: "tool", toolName: "actions.invoke", content: JSON.stringify(result) };
    const total = (chars: number): number =>
      contextTokens([{ role: "system", content: "i".repeat(chars) }, { role: "user", content: "go" }, call, toolMessage]);
    let chars = 1000;
    while (total(chars) < allowance - tools + 20) chars += 1;
    expect(total(chars)).toBeLessThan(allowance); // fits only if the schemas were ignored
    const registry = createRegistry([
      {
        id: "files.fixture",
        description: "Fixture",
        args: z.object({}).strict(),
        kind: "read",
        approval: "none",
        example: {},
        execute: () => result,
      },
    ]);
    let rounds = 0;
    const outcome = await runTurn({
      userText: "go",
      instructions: "i".repeat(chars),
      history: [],
      numCtx: 8192,
      tools: true,
      context: { actor: "model", threadId: "thread" },
      gate: createRequestGate(),
      registry,
      model: async () => {
        rounds += 1;
        return [
          {
            message: {
              tool_calls: [{ id: "call-1", function: { name: "actions.invoke", arguments: { name: "files.fixture", args: {} } } }],
            },
            done: true,
          },
        ];
      },
    });
    expect(outcome.stop).toBe("capacity");
    expect(rounds).toBe(1);
  });

  it("bounds responder history to 4 records and 1024 tokens and keeps the original purpose", () => {
    const history = Array.from({ length: 10 }, (_, index) => ({
      role: (index % 2 ? "assistant" : "user") as "user" | "assistant",
      content: `message ${index} ${"h".repeat(1200)}`,
      messageId: `m${index}`,
    }));
    const responder = prepareInvocation({
      purpose: "responder",
      value: { purpose: "List my projects", status: "completed", findings: ["f"], errors: [], uncertainty: false },
      history,
    });
    expect(responder.history.length).toBeLessThanOrEqual(4);
    expect(responder.omissions?.history).toBe(10 - responder.history.length);
    expect(responder.history.at(-1)?.messageId).toBe("m9");
    expect((responder.task as { purpose: string }).purpose).toBe("List my projects");
    expect(responder.policy.allowed.actions).toEqual([]);
  });

  it("only supplies project-list presentation guidance when verified project findings exist", () => {
    const read = prepareInvocation({
      purpose: "responder",
      value: { status: "completed", findings: ["The secret word is marmalade."], errors: [], uncertainty: false },
    });
    expect(read.instructions.toLowerCase()).not.toContain("registered project");
    expect(read.policy.allowed.actions).toEqual([]);
    const projects = prepareInvocation({
      purpose: "responder",
      value: { status: "completed", findings: ["Registered projects:\nwatcher at C:/fixture"], errors: [], uncertainty: false },
    });
    expect(projects.instructions.toLowerCase()).toContain("every registered project alias");
  });

  it("gives existing-source edits explicit byte-preservation guidance without changing source bytes", () => {
    const source = "# Original\r\nKeep this body.\r\n\r\nLast line.\r\n";
    const edit = prepareInvocation({ purpose: "writer", value: { request: "Change only the heading.", source } });
    expect(edit.task).toMatchObject({ source });
    expect(edit.instructions).toContain("line endings");
    expect(edit.instructions).toContain("final line feed");
  });

  it("drops old history so a later tool result still fits when history filled the allowance", async () => {
    const history: ContextMessage[] = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `Earlier ${index} ${"background ".repeat(100)}`,
      messageId: `h${index}`,
    }));
    const registry = createRegistry([
      {
        id: "files.fixture",
        description: "Fixture",
        args: z.object({}).strict(),
        kind: "read",
        approval: "none",
        example: {},
        execute: () => ({ action: "files.fixture", status: "success", summary: "r".repeat(1500) }),
      },
    ]);
    let round = 0;
    const outcome = await runTurn({
      userText: "go",
      history,
      numCtx: 4096,
      tools: true,
      context: { actor: "model", threadId: "thread" },
      gate: createRequestGate(),
      registry,
      model: async () => {
        round += 1;
        return round === 1
          ? [
              {
                message: {
                  tool_calls: [{ id: "c1", function: { name: "actions.invoke", arguments: { name: "files.fixture", args: {} } } }],
                },
                done: true,
              },
            ]
          : [{ message: { content: "done" }, done: true }];
      },
    });
    expect(outcome.stop).toBe("completed");
    expect(outcome.removedCount).toBeGreaterThan(history.length - 40 + 0);
  });
});

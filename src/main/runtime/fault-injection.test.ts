import { viewPrepared } from "../test-support/prepared";
import { describe, expect, it, vi, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { VERBO_MIGRATIONS, migrateDatabase } from "../db/migrate";
import { createAssetStore } from "../files/asset-store";
import { createTurnDispatcher } from "./turn-dispatcher";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { runWorkflowTurn } from "./workflow-runner";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { createRegistry, type Capability } from "../test-support/registry";
import { persistCommandReceipt } from "../test-support/receipts";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { PagingStore } from "../../../../alo/src/web/paging-store";
import { openProfile } from "../../../../alo/src/profile/database";
import { registryForDatabase } from "../capabilities/catalog";
import { createInvocationPolicy } from "../agents/policy";
import { liveById } from "./turn-session";
import type { invokeAgent } from "../agents/invoke";
import type { routeGlobalRequest } from "../agents/routing";
import type { GuidanceAssignment } from "../agents/guidance";

const directories: string[] = [];
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of directories.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function setup(
  route: typeof routeGlobalRequest,
  invoke: typeof invokeAgent,
  guidance?: () => GuidanceAssignment[],
  capabilities: Capability[] = [],
): {
  database: DatabaseSync;
  controller: ReturnType<typeof createTurnController>;
  events: ChatEvent[];
  envelope: {
    threadId: string;
    userMessageId: string;
    assistantMessageId: string;
    source: "typed";
    admission: "immediate";
    text: string;
    attachmentIds: string[];
  };
  assets: ReturnType<typeof createAssetStore>;
  directory: string;
  effects: import("vitest").Mock<() => { action: string; status: "success"; summary: string }>;
  registry: ReturnType<typeof createRegistry>;
  store: ReturnType<typeof createWorkflowExecutionStore>;
} {
  mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-24-fault-test-"));
  directories.push(directory);
  mkdirSync(join(directory, "assets"));

  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateDatabase(database, VERBO_MIGRATIONS);
  database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Fault Integration',1,1)").run();

  const effects = vi.fn(() => ({
    action: "files.create",
    status: "success" as const,
    summary: "Created note.",
  }));

  const registry = createRegistry(
    [
      {
        id: "files.create",
        description: "Fixture create",
        kind: "mutation",
        args: z.object({ path: z.string().optional() }).strict(),
        approval: "none",
        example: {},
        execute: effects,
      },
      ...capabilities,
    ],
    { finalize: (value) => persistCommandReceipt(database, value) },
  );

  const assets = createAssetStore(database, join(directory, "assets"));
  const dispatcher = createTurnDispatcher(database);
  const gate = createRequestGate();
  const events: ChatEvent[] = [];

  const controller = createTurnController({
    database,
    dispatcher,
    retryDelays: [],
    work: (input) =>
      runWorkflowTurn({
        ...input,
        database,
        settings: DEFAULT_CHAT_SETTINGS,
        assets,
        registry,
        gate,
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

  const envelope = {
    threadId: "thread",
    userMessageId: "user-one",
    assistantMessageId: "assistant-one",
    source: "typed" as const,
    admission: "immediate" as const,
    text: "Test fault scenario",
    attachmentIds: [],
  };

  return {
    database,
    controller,
    events,
    envelope,
    assets,
    directory,
    effects,
    registry,
    store: createWorkflowExecutionStore(database),
  };
}

describe("lifecycle and state fault hardening (Slice 10)", () => {
  it("reconciles crash before dispatch and uncertain effects without replaying", () => {
    const { store } = setup(async () => ({ value: { kind: "new", workflowId: "commander", workflowVersion: 1 }, corrections: 0 }), vi.fn());

    const execution = store.create({
      workflowId: "commander",
      definitionVersion: 1,
      threadId: "thread",
      branchAnchorId: null,
      requestMessageId: "user",
      parameters: { request: "Do it", target: null },
      firstStepId: "operate",
    });

    const active = store.beginStep(execution, "operate", "turn-1", "commander.output.v1");

    // Attempt 1: claimed but never dispatched (crash before dispatch)
    store.claimAttempt({
      executionId: execution.id,
      stepRunId: active.stepRunId,
      ordinal: 0,
      actionId: "files.create",
      digest: "d1",
      preconditions: {},
    });

    // Attempt 2: dispatched but receipt missing/uncertain (crash after effect / before receipt)
    const claim2 = store.claimAttempt({
      executionId: execution.id,
      stepRunId: active.stepRunId,
      ordinal: 1,
      actionId: "files.create",
      digest: "d2",
      preconditions: {},
    });
    store.transitionAttempt(claim2.id, "claimed", "dispatched");

    // Reconcile on restart
    store.reconcileInterrupted();

    const attempts = store.attempts(execution.id);
    expect(attempts[0].state).toBe("claimed");
    expect(attempts[1].state).toBe("uncertain"); // Dispatched without receipt -> marked uncertain

    // Execution is suspended for human review, not silently replayed or completed
    const updated = store.read(execution.id);
    expect(updated?.status).toBe("suspended");
    expect(updated?.reason).toBe("restart_requires_review");
  });

  it("rejects concurrent resume on stale execution revision", async () => {
    const { store } = setup(
      async () => ({ value: { kind: "new", workflowId: "conversational", workflowVersion: 1 }, corrections: 0 }),
      vi.fn(),
    );

    const execution = store.create({
      workflowId: "conversational",
      definitionVersion: 1,
      threadId: "thread",
      branchAnchorId: null,
      requestMessageId: "user",
      parameters: { request: "Chat" },
      firstStepId: "reply",
    });

    // Valid update advances revision from 0 to 1
    const v1 = store.update(execution.id, 0, {
      status: "running",
      checkpoint: {
        currentStepId: "reply",
        outputs: {},
        status: "running",
      },
    });
    expect(v1.revision).toBe(1);

    // Stale concurrent update using old revision 0 is rejected by compare-and-swap
    expect(() =>
      store.update(execution.id, 0, {
        status: "failed",
        checkpoint: { currentStepId: null, outputs: {}, status: "failed" },
      }),
    ).toThrow(/revision/i);
  });

  it("blocks continuation when guidance changes while suspended", { timeout: 20000 }, async () => {
    let currentGuidance: GuidanceAssignment[] = [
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

    const { controller, envelope, store, events } = setup(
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
              value: { kind: "new", workflowId: "commander", workflowVersion: 1 },
              corrections: 0,
            },
      invoke,
      () => currentGuidance,
    );

    // Turn 1 suspends with guidance
    await controller.admitTurn(envelope, (e) => events.push(e)).completion;
    const executions = store.list("thread");
    expect(executions[0].status).toBe("awaiting_input");

    // Guidance changes while suspended
    currentGuidance = [
      {
        id: "style",
        reference: "work:/style.md",
        scopeId: "work",
        audiences: ["writer"],
        sha256: "b".repeat(64),
      },
    ];

    // Turn 2 attempts resume
    await controller.admitTurn(
      {
        ...envelope,
        userMessageId: "user-two",
        assistantMessageId: "assistant-two",
        branchAnchor: "assistant-one",
        text: "yes",
      },
      (e) => events.push(e),
    ).completion;

    // Continuation was blocked because guidance configuration changed
    expect(calls).toBe(1); // Never dispatched turn 2 to model
    expect(store.read(executions[0].id)?.checkpoint.result).toMatchObject({
      status: "blocked",
      code: "guidance_changed",
    });
  });

  it("handles missing asset gracefully without crashing or hallucinating content", async () => {
    const events: ChatEvent[] = [];
    const invoke: typeof invokeAgent = (async <T>() =>
      ({
        output: { body: "Hello draft" } as unknown as T,
        outcome: {
          stop: "completed",
          content: "Hello draft",
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      }) as unknown as Awaited<ReturnType<typeof invokeAgent<T>>>) as typeof invokeAgent;

    const { controller, envelope, assets } = setup(
      async () => ({ value: { kind: "new", workflowId: "conversational", workflowVersion: 1 }, corrections: 0 }),
      invoke,
    );

    // Mock asset store returning null (missing asset / content unavailable)
    vi.spyOn(assets, "text").mockReturnValue(null);

    // Admitting turn where asset is missing/unavailable
    await controller.admitTurn(envelope, (e) => events.push(e)).completion;

    // Controller catches error, emits fallback notice, and reports turn status as failed
    const statusEvent = events.find((e): e is Extract<ChatEvent, { type: "turn_status" }> => e.type === "turn_status");
    expect(statusEvent).toBeDefined();
    expect(statusEvent?.stop).toBe("failed");

    const deltaEvent = events.find((e): e is Extract<ChatEvent, { type: "delta" }> => e.type === "delta");
    expect(deltaEvent).toBeDefined();
    expect(deltaEvent?.text).toContain("saved conversational content is unavailable");
  });

  it.each([
    { scenario: "restarted service", instance: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", ttlMs: 600_000, expected: { status: "error", code: "restarted_service_cursor" } },
    { scenario: "expired cursor", instance: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ttlMs: -100, expected: { status: "error", code: "expired_cursor" } },
    { scenario: "issuing service positive control", instance: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ttlMs: 600_000, expected: { status: "success" } },
  ])("checks $scenario through a real web.next dispatch", async ({ instance, ttlMs, expected }) => {
    // Seed the isolated Alo profile on disk, then dispatch through the real registry -> bridge -> Alo child.
    const profile = openProfile(process.env.VERBO_ALO_PROFILE!);
    const store = new PagingStore(profile);
    const alpha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const policy = createInvocationPolicy({
      id: "inv-restart",
      agentId: "commander",
      exposed: true,
      allowed: { modules: ["web"], actions: [] },
      discoverable: { modules: ["web"], actions: [] },
      forbidden: [],
    });
    const result = { title: "R", url: "https://example.com/1", snippet: "s", engine: "duckduckgo" as const };
    try {
      store.saveSession({
        cursor: "cur_test",
        threadId: "thread-1",
        invocationId: "inv-restart",
        executionId: null,
        serviceInstanceId: alpha,
        query: "test",
        category: "general",
        engines: ["duckduckgo"],
        results: [result, { ...result, url: "https://example.com/2" }],
        failures: [],
        offset: 1,
        pageSize: 1,
        ttlMs,
      });
    } finally {
      profile.close();
    }
    const binding = (instance: string): NonNullable<Parameters<typeof registry.invoke>[2]["webBinding"]> => ({
      baseUrl: "http://127.0.0.1:9",
      apiVersion: "1",
      serviceInstanceId: instance,
      tokenPath: "unused",
      settingsVersion: "abcdef0123456789abcdef",
      settings: { engines: ["duckduckgo" as const], timeoutMs: 4000 },
    });
    const verboDatabase = new DatabaseSync(":memory:");
    databases.push(verboDatabase);
    migrateDatabase(verboDatabase, VERBO_MIGRATIONS);
    verboDatabase.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread-1','Web',1,1)").run();
    const registry = registryForDatabase(verboDatabase);
    const dispatch = (cursor: string, instance: string): ReturnType<typeof registry.invoke> =>
      registry.invoke("web.next", { cursor }, { actor: "model", threadId: "thread-1", invocation: policy, webBinding: binding(instance) });
    expect(await dispatch("cur_test", instance)).toMatchObject(expected);
    if (expected.code === "restarted_service_cursor") {
      // Rejection must leave the issuing service's session untouched.
      const verify = openProfile(process.env.VERBO_ALO_PROFILE!);
      try {
        expect(new PagingStore(verify).getSession("cur_test")?.offset).toBe(1);
      } finally {
        verify.close();
      }
    }
  });

  it("settles turn as cancelled immediately when abort signal fires", async () => {
    const events: ChatEvent[] = [];
    const invoke: typeof invokeAgent = async (input) => {
      // Wait for cancellation signal
      await new Promise<void>((_, reject) => {
        input.budget.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
      return {
        output: {} as never,
        outcome: {
          stop: "completed",
          content: "never",
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      };
    };

    const { controller, envelope } = setup(
      async () => ({ value: { kind: "new", workflowId: "conversational", workflowVersion: 1 }, corrections: 0 }),
      invoke,
    );

    const admission = controller.admitTurn(envelope, (e) => events.push(e));

    // Abort active live turn mid-inference
    const live = liveById(admission.turnId);
    expect(live).toBeDefined();
    live?.abort.abort();

    await admission.completion;

    const statusEvent = events.find((e): e is Extract<ChatEvent, { type: "turn_status" }> => e.type === "turn_status");
    expect(statusEvent).toBeDefined();
    expect(statusEvent?.stop).toBe("cancelled");
  });
});

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ExchangeTrace, ModelExchange } from "../../shared/model-exchange";
import { createInvocationPolicy, withInvocation } from "../agents/policy";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { expandHistoryWithTurnEvents } from "../db/turn-events";
import { streamOllamaTurn } from "../services/ollama-turn-stream";
import {
  beginModelExchange,
  captureCommand,
  captureAgentInvocation,
  purgeTurnDiagnostics,
  recordExchangeTrace,
  readModelExchanges,
  readModelExchangesAsync,
  saveExchangeTrace,
  saveModelExchange,
  withExchangeAgent,
  withModelExchanges,
} from "./model-exchange";
import { createRequestGate } from "./request-gate";

afterEach(() => vi.unstubAllGlobals());
const read = (text = "fixture", signal = new AbortController().signal): Promise<unknown[]> =>
  streamOllamaTurn(
    [
      { role: "system", content: "Full instructions\nnext line" },
      { role: "user", content: text },
    ],
    DEFAULT_CHAT_SETTINGS,
    signal,
    () => {},
    { tools: false, format: { type: "object" } },
  );

describe("actual model exchange capture", () => {
  it("records agent dispatch and return with the same invocation, preserving failures", async () => {
    const trace: ExchangeTrace[] = [];
    const error = new Error("provider unavailable");
    await expect(withModelExchanges(() => {}, () => captureAgentInvocation(
      { agentId: "commander", invocationId: "invocation-one" }, async () => { throw error; },
    ), (record) => trace.push(structuredClone(record)))).rejects.toBe(error);
    expect(trace.map((record) => record.kind)).toEqual(["capture_started", "agent_dispatch", "agent_return"]);
    expect(trace.slice(1).every((record) => record.agent?.invocationId === "invocation-one")).toBe(true);
    expect(trace[2]?.payload).toMatchObject({ stop: "failed" });
  });
  it("reports diagnostic loss once, without changing model completion even if notification also fails", () => {
    const lost = vi.fn(() => { throw new Error("notification unavailable"); });
    const write = (): never => { throw new Error("disk unavailable"); };
    const value = withModelExchanges(write, () => {
      const exchange = beginModelExchange('{"messages":[]}')!;
      exchange.chunk({ done: true });
      recordExchangeTrace("stage", { state: "started" });
      exchange.finish();
      return "task completed";
    }, write, lost);
    expect(value).toBe("task completed");
    expect(lost).toHaveBeenCalledOnce();
  });
  it("orders model sends/replies, nested command requests/results and controller choices without changing their values", async () => {
    const records: ModelExchange[] = [];
    const trace: ExchangeTrace[] = [];
    const args = { query: "all fields", filters: { enabled: false, optional: null }, entityId: "opaque" };
    const result = { action: "web.search", status: "success", summary: "Found results", data: { text: "Full result" } };
    const work = vi.fn(async () => result);
    await withModelExchanges(
      (value) => records.push(structuredClone(value)),
      () =>
        withExchangeAgent({ agentId: "commander", purpose: "commander", modelProfileId: "commander" }, async () => {
          const first = beginModelExchange('{"messages":[{"role":"user","content":"Exact task"}]}')!;
          first.chunk({ message: { content: "Command requested" }, done: true });
          first.finish();
          expect(await captureCommand("actions.invoke", { name: "web.search", args }, () => captureCommand("web.search", args, work))).toBe(
            result,
          );
          recordExchangeTrace("workflow_decision", { type: "branch", value: "write", nextStepId: "write-body" });
          const second = beginModelExchange('{"messages":[]}')!;
          second.chunk({ done: true });
          second.finish();
        }),
      (value) => trace.push(structuredClone(value)),
    );
    expect(work).toHaveBeenCalledTimes(1);
    expect(trace.map((record) => record.kind)).toEqual([
      "capture_started",
      "command_input",
      "command_input",
      "command_output",
      "command_output",
      "workflow_decision",
    ]);
    expect(trace[2]).toMatchObject({
      payload: { name: "web.search", args },
      parentSpanId: trace[1].spanId,
      agent: { agentId: "commander" },
    });
    expect(trace[3].payload).toEqual({ name: "web.search", result });
    expect(records[1]).toMatchObject({ startedOrder: 2, finishedOrder: 3, agent: { purpose: "commander" } });
    expect(trace[1].order).toBe(4);
    expect(trace.at(-1)!.order).toBeLessThan(records.at(-1)!.startedOrder!);
  });

  it("keeps command errors, omission limits and recorder failures observational", async () => {
    const trace: ExchangeTrace[] = [];
    const failure = new Error("Original command failure");
    await expect(
      withModelExchanges(
        () => {},
        () =>
          captureCommand("fixture", { body: "x".repeat(8 * 1024 * 1024) }, async () => {
            throw failure;
          }),
        (value) => trace.push(structuredClone(value)),
      ),
    ).rejects.toBe(failure);
    expect(trace[1]).toMatchObject({ kind: "command_input", capture: "omitted-limit", payload: null });
    expect(trace[2]).toMatchObject({ kind: "command_output", payload: { name: "fixture", error: "Error: Original command failure" } });
    await expect(
      withModelExchanges(
        () => {},
        () => captureCommand("fixture", {}, async () => 42),
        () => {
          throw new Error("disk full");
        },
      ),
    ).resolves.toBe(42);
    const opaqueFailure = {
      toString: () => {
        throw new Error("Cannot stringify");
      },
    };
    await expect(
      withModelExchanges(
        () => {},
        () =>
          captureCommand("fixture", {}, async () => {
            throw opaqueFailure;
          }),
        () => {},
      ),
    ).rejects.toBe(opaqueFailure);
  });
  it("retains the queued caller's capture scope and invocation identity", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response('{"done":true}')),
    );
    const gate = createRequestGate();
    const first: ModelExchange[] = [],
      second: ModelExchange[] = [];
    let release!: () => void;
    const policy = (id: string): ReturnType<typeof createInvocationPolicy> =>
      createInvocationPolicy({
        id,
        agentId: "decision",
        allowed: { modules: [], actions: [] },
        discoverable: { modules: [], actions: [] },
        exposed: false,
        forbidden: [],
      });
    const firstJob = withModelExchanges(
      (value) => first.push(structuredClone(value)),
      () =>
        withInvocation(policy("first"), () =>
          gate.schedule(1, async () => {
            await new Promise<void>((done) => {
              release = done;
            });
            return read("first");
          }),
        ),
    );
    const queuedJob = withModelExchanges(
      (value) => second.push(structuredClone(value)),
      () => withInvocation(policy("second"), () => gate.schedule(0, () => read("second"))),
    );
    await new Promise((done) => setTimeout(done, 0));
    release();
    await Promise.all([firstJob, queuedJob]);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(first.at(-1)?.invocation?.id).toBe("first");
    expect(second.at(-1)?.invocation?.id).toBe("second");
  });
  it("captures exact wire fields and every delivered chunk without another fetch", async () => {
    const chunks = [
      {
        message: {
          thinking: "fixture thinking",
          content: "part one",
          tool_calls: [{ function: { name: "fixture", arguments: { value: 2 } } }],
        },
      },
      { message: { content: " and two" }, done: true, eval_count: 9 },
    ];
    const fetch = vi.fn().mockResolvedValue(new Response(chunks.map((value) => JSON.stringify(value)).join("\n")));
    vi.stubGlobal("fetch", fetch);
    const records: ModelExchange[] = [];
    const policy = createInvocationPolicy({
      id: "invoke",
      agentId: "decision",
      allowed: { modules: [], actions: [] },
      discoverable: { modules: [], actions: [] },
      exposed: false,
      forbidden: ["shell"],
    });
    const result = await withModelExchanges(
      (value) => records.push(structuredClone(value)),
      () => withInvocation(policy, () => read()),
    );
    const final = records.at(-1)!;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(final.request).toEqual(JSON.parse(fetch.mock.calls[0][1].body));
    expect(final.response).toEqual(chunks);
    expect(result).toEqual(chunks);
    expect(final).toMatchObject({
      status: "completed",
      capture: "full",
      httpStatus: 200,
      invocation: { id: "invoke", agentId: "decision" },
    });
    expect(records[0].status).toBe("running");
  });

  it.each(["http", "provider", "malformed", "cancelled"])("records %s failure honestly with no retry", async (kind) => {
    const records: ModelExchange[] = [];
    const abort = new AbortController();
    const fetch = vi.fn().mockImplementation(async () => {
      if (kind === "cancelled") {
        abort.abort();
        throw new Error("aborted");
      }
      return kind === "http"
        ? new Response("raw provider failure", { status: 500 })
        : new Response(kind === "provider" ? '{"error":"XML syntax error"}' : '{"message":{"content":"partial"}}\n{');
    });
    vi.stubGlobal("fetch", fetch);
    const pending = withModelExchanges(
      (value) => records.push(structuredClone(value)),
      () => read("fixture", abort.signal),
    );
    if (kind === "malformed") await pending;
    else await expect(pending).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(records.at(-1)?.status).toBe(kind === "malformed" ? "incomplete" : kind === "cancelled" ? "cancelled" : "failed");
    if (kind === "http") expect(records.at(-1)).toMatchObject({ httpStatus: 500, response: [{ error: "raw provider failure" }] });
    if (kind === "malformed") expect(records.at(-1)?.response.at(-1)).toEqual({ parseError: true, raw: "{" });
  });

  it("isolates concurrent turn scopes, excludes unscoped requests, and ignores recorder failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response('{"done":true}')),
    );
    const first: ModelExchange[] = [],
      second: ModelExchange[] = [];
    await Promise.all([
      withModelExchanges(
        (value) => first.push(structuredClone(value)),
        () => read("first"),
      ),
      withModelExchanges(
        (value) => second.push(structuredClone(value)),
        () => read("second"),
      ),
    ]);
    expect(JSON.stringify(first.at(-1)?.request)).toContain("first");
    expect(JSON.stringify(second.at(-1)?.request)).toContain("second");
    expect(beginModelExchange("{}")).toBeUndefined();
    await expect(
      withModelExchanges(
        () => {
          throw new Error("disk full");
        },
        () => read(),
      ),
    ).resolves.toEqual([{ done: true }]);
  });

  it("marks oversized capture as omitted without changing completion status", () => {
    let final: ModelExchange | undefined;
    withModelExchanges(
      (value) => {
        final = structuredClone(value);
      },
      () => {
        const capture = beginModelExchange(JSON.stringify({ messages: ["x".repeat(8 * 1024 * 1024)] }))!;
        capture.chunk({ done: true });
        capture.finish();
      },
    );
    expect(final).toMatchObject({ capture: "omitted-limit", status: "completed", request: null, response: [] });
  });

  it("keeps provider metrics after the raw capture is clipped and never invents unsent settings", () => {
    let final: ModelExchange | undefined;
    withModelExchanges(
      (value) => {
        final = structuredClone(value);
      },
      () => {
        const capture = beginModelExchange(JSON.stringify({ model: "qwen3:8b", messages: ["x".repeat(8 * 1024 * 1024)], options: {} }))!;
        capture.chunk({ done: true, done_reason: "stop", prompt_eval_count: 1200, eval_count: 80 });
        capture.finish();
      },
    );
    expect(final?.capture).toBe("omitted-limit");
    expect(final?.metrics).toMatchObject({ promptTokens: 1200, generatedTokens: 80, doneReason: "stop", assignedContextWindow: null });
    // temperature, think, num_ctx and keep_alive were not sent, so they are absent rather than defaulted.
    expect(final?.effectiveSettings).toEqual({ model: "qwen3:8b", tools: false, hasFormat: false });
  });
});

describe("message-owned persisted diagnostics", () => {
  it("retains multiple model calls without leaking them into history or another chat", async () => {
    const database = new DatabaseSync(":memory:");
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('chat','Fixture',1,1)").run();
    database
      .prepare(
        "INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES('reply','chat','assistant','{}','complete',1)",
      )
      .run();
    try {
      withModelExchanges(
        (value) => saveModelExchange(database, { threadId: "chat", assistantMessageId: "reply", turnId: "turn" }, value),
        () => {
          recordExchangeTrace("workflow_decision", { type: "routing", decision: { kind: "new", workflowId: "commander" } });
          for (let i = 0; i < 2; i++) {
            const capture = beginModelExchange(JSON.stringify({ messages: [{ role: "system", content: `secret context ${i}` }] }))!;
            capture.chunk({ done: true });
            capture.finish();
          }
        },
        (value) => saveExchangeTrace(database, { threadId: "chat", assistantMessageId: "reply", turnId: "turn" }, value),
      );
      expect(readModelExchanges(database, { threadId: "chat", messageId: "reply" }).requests).toHaveLength(2);
      expect(readModelExchanges(database, { threadId: "chat", messageId: "reply" }).trace?.map((record) => record.kind)).toEqual([
        "capture_started",
        "workflow_decision",
      ]);
      expect(await readModelExchangesAsync(database, { threadId: "chat", messageId: "reply" })).toEqual(
        readModelExchanges(database, { threadId: "chat", messageId: "reply" }),
      );
      const changed = {
        ...readModelExchanges(database, { threadId: "chat", messageId: "reply" }).requests[0],
        status: "failed" as const,
        error: "Updated fixture",
      };
      saveModelExchange(database, { threadId: "chat", assistantMessageId: "reply", turnId: "turn" }, changed);
      expect((await readModelExchangesAsync(database, { threadId: "chat", messageId: "reply" })).requests[0]).toEqual(changed);
      await expect(readModelExchangesAsync(database, { threadId: "other", messageId: "reply" })).rejects.toThrow(/belong/u);
      expect(() => readModelExchanges(database, { threadId: "other", messageId: "reply" })).toThrow(/belong/u);
      expect(expandHistoryWithTurnEvents(database, [{ id: "reply", role: "assistant", content: "visible reply" }])).toEqual([
        { role: "assistant", content: "visible reply" },
      ]);
      database.prepare("DELETE FROM messages WHERE thread_id='chat'").run();
      database.prepare("DELETE FROM threads WHERE id='chat'").run();
      expect(database.prepare("SELECT count(*) AS count FROM turn_events").get()?.count).toBe(0);
    } finally {
      database.close();
    }
  });

  it("extracts per-invocation generation settings, token usage metrics, context manifest, and reports expired detailsStatus after purgeTurnDiagnostics", async () => {
    const database = new DatabaseSync(":memory:");
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('chat','Fixture',1,1)").run();
    database
      .prepare(
        "INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES('reply','chat','assistant','{\"parts\":[{\"type\":\"data\",\"name\":\"execution-trace\"}]}','complete',1)",
      )
      .run();
    try {
      withModelExchanges(
        (value) => saveModelExchange(database, { threadId: "chat", assistantMessageId: "reply", turnId: "turn" }, value),
        () =>
          withExchangeAgent(
            {
              agentId: "writer",
              purpose: "writer",
              modelProfileId: "writer",
              configuredSettings: {
                model: "qwen3:8b",
                profileId: "writer",
                temperature: 0.25,
                think: false,
                numCtx: 8192,
                keepAlive: "5m",
              },
              contextManifest: {
                numCtx: 8192,
                budgetTokens: 6144,
                wireOverheadTokens: 16,
                mandatoryTokens: 1200,
                totalEstimatedTokens: 1200,
                fits: true,
                historyIncludedCount: 1,
                historyOmittedCount: 0,
                toolEventsCount: 0,
                sections: [
                  {
                    id: "system",
                    label: "System & role instructions",
                    bytes: 4000,
                    tokens: 1000,
                  },
                ],
              },
              queueWaitMs: 35,
            },
            () => {
              const capture = beginModelExchange(
                JSON.stringify({
                  model: "qwen3:8b",
                  think: false,
                  options: { temperature: 0.25, num_ctx: 8192 },
                  messages: [{ role: "system", content: "Write body" }],
                }),
              )!;
              capture.chunk({
                message: { content: '{"body":"draft"}' },
                done: true,
                done_reason: "stop",
                prompt_eval_count: 1450,
                eval_count: 85,
                total_duration: 500_000_000,
                load_duration: 10_000_000,
                prompt_eval_duration: 200_000_000,
                eval_duration: 290_000_000,
              });
              capture.finish();
            },
          ),
      );

      const loaded = readModelExchanges(database, { threadId: "chat", messageId: "reply" });
      expect(loaded.detailsStatus).toBe("available");
      const exchange = loaded.requests[0]!;
      expect(exchange.effectiveSettings).toMatchObject({
        model: "qwen3:8b",
        profileId: "writer",
        temperature: 0.25,
        think: false,
        numCtx: 8192,
      });
      expect(exchange.metrics).toMatchObject({
        promptTokens: 1450,
        generatedTokens: 85,
        estimatedPromptTokens: 1200,
        assignedContextWindow: 8192,
        promptBudgetTokens: 6144,
        utilizationBasis: "provider",
        queueWaitMs: 35,
        doneReason: "stop",
      });
      expect(exchange.contextManifest?.sections[0]?.id).toBe("system");

      // Purge turn diagnostics and verify detailsStatus transitions to "expired"
      const purged = purgeTurnDiagnostics(database, { threadId: "chat" });
      expect(purged.deletedRows).toBeGreaterThan(0);
      const afterPurge = readModelExchanges(database, { threadId: "chat", messageId: "reply" });
      expect(afterPurge.requests).toHaveLength(0);
      expect(afterPurge.detailsStatus).toBe("expired");
    } finally {
      database.close();
    }
  });
});

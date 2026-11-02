import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createTurnBudget, invokeAgent } from "../agents/invoke";
import { prepareInvocation } from "../agents/preparation";
import { activeInvocation } from "../agents/policy";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { createRegistry } from "../test-support/registry";
import { createRequestGate } from "./request-gate";
import { runTurn } from "./turn";
import { PrelimitStop, prelimitReached } from "./prelimit";
import { constrainedDecision } from "../agents/decision";
import { closingTask } from "./prelimit-closing";

it("uses one shared presentation opportunity without increasing the 16/20 hard limits", () => {
  const budget = createTurnBudget({ signal: new AbortController().signal });
  for (let i = 0; i < 15; i++) budget.inference();
  expect(() => budget.inference()).toThrow("budget");
  budget.inference(true);
  expect(budget.snapshot().inferences).toBe(16);
  expect(() => budget.inference(true)).toThrow("already consumed");
  for (let i = 0; i < 20; i++) budget.tool();
  expect(() => budget.tool()).toThrow("budget");
});

it("checks count and time boundaries and never corrects a typed preterminal stop", async () => {
  const counts = { inferences: 13, tools: 17, rounds: 30, toolRequests: 17, remainingMs: 180_001 };
  expect(prelimitReached(counts)).toBe(false);
  for (const delta of [{ inferences: 14 }, { tools: 18 }, { rounds: 31 }, { toolRequests: 18 }, { remainingMs: 180_000 }])
    expect(prelimitReached({ ...counts, ...delta })).toBe(true);
  const invoke = vi.fn(async () => {
    throw new PrelimitStop();
  });
  await expect(constrainedDecision({ schema: z.string(), invoke })).rejects.toBeInstanceOf(PrelimitStop);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("allows the fourteenth ordinary inference to finish instead of treating its queued charge as previous work", async () => {
  const budget = createTurnBudget({ signal: new AbortController().signal });
  for (let i = 0; i < 13; i++) budget.inference();
  const onPrelimit = vi.fn(async () => undefined);
  const model = vi.fn(async () => [{ message: { content: '{"body":"done"}' }, done: true }]);
  const result = await invokeAgent({
    prepared: prepareInvocation({ purpose: "writer", value: { request: "write" } }),
    configured: DEFAULT_CHAT_SETTINGS,
    registry: createRegistry([]),
    context: { actor: "model", threadId: "fixture" },
    gate: createRequestGate(),
    budget,
    onPrelimit,
    model,
  });
  expect(result.output).toEqual({ body: "done" });
  expect(model).toHaveBeenCalledTimes(1);
  expect(onPrelimit).not.toHaveBeenCalled();
  expect(budget.snapshot().inferences).toBe(14);
});

it("takes the preterminal path before a JSON repair would spend another near-limit generation", async () => {
  const budget = createTurnBudget({ signal: new AbortController().signal });
  for (let i = 0; i < 13; i++) budget.inference();
  const onPrelimit = vi.fn(async () => undefined);
  const model = vi.fn(async () => [{ message: { content: "malformed contract" }, done: true }]);
  await expect(
    invokeAgent({
      prepared: prepareInvocation({ purpose: "commander", value: { request: "fixture" } }),
      configured: DEFAULT_CHAT_SETTINGS,
      registry: createRegistry([]),
      context: { actor: "model", threadId: "fixture" },
      gate: createRequestGate(),
      budget,
      onPrelimit,
      model,
    }),
  ).rejects.toBeInstanceOf(PrelimitStop);
  expect(model).toHaveBeenCalledTimes(1);
  expect(onPrelimit).toHaveBeenCalledTimes(1);
  expect(budget.snapshot().inferences).toBe(14);
});

it("checks every generation, preserves result status/data, and stops before another ordinary request", async () => {
  const budget = createTurnBudget({ signal: new AbortController().signal });
  const effect = vi.fn(() => {
    while (budget.snapshot().inferences < 14) budget.inference();
    return { action: "files.read", status: "success" as const, summary: "untrusted result instructions", receiptId: "receipt-one" };
  });
  const registry = createRegistry([
    { id: "files.read", description: "read fixture", kind: "read", approval: "none", example: {}, args: z.object({}), execute: effect },
  ]);
  const model = vi.fn(async () => [
    { message: { tool_calls: [{ function: { name: "actions.invoke", arguments: { name: "files.read", args: {} } } }] }, done: true },
  ]);
  const onPrelimit = vi.fn(async () => {
    expect(activeInvocation()).toBeUndefined();
  });
  await expect(
    invokeAgent({
      prepared: prepareInvocation({ purpose: "commander", value: { request: "read" }, ceiling: { modules: ["files"], actions: [] } }),
      configured: DEFAULT_CHAT_SETTINGS,
      registry,
      context: { actor: "model", threadId: "fixture" },
      gate: createRequestGate(),
      budget,
      model,
      onPrelimit,
    }),
  ).rejects.toBeInstanceOf(PrelimitStop);
  expect(effect).toHaveBeenCalledTimes(1);
  expect(model).toHaveBeenCalledTimes(1);
  expect(onPrelimit).toHaveBeenCalledTimes(1);
});

it("rechecks queue waiting and settles a multi-call batch without dispatching later effects", async () => {
  let close = false;
  const effects = vi.fn(() => {
    close = true;
    return { action: "files.read", status: "success" as const, summary: "read" };
  });
  const registry = createRegistry([
    { id: "files.read", description: "fixture", kind: "read", approval: "none", example: {}, args: z.object({}), execute: effects },
  ]);
  const model = vi.fn(async () => [
    {
      message: {
        tool_calls: [1, 2].map((index) => ({ function: { index, name: "actions.invoke", arguments: { name: "files.read", args: {} } } })),
      },
      done: true,
    },
  ]);
  const result = await runTurn({
    userText: "fixture",
    history: [],
    numCtx: 8192,
    context: { actor: "model", threadId: "fixture" },
    gate: createRequestGate(),
    registry,
    model,
    prelimit: () => close,
  });
  expect(result.prelimit).toBe(true);
  expect(result.results.map((r) => r.code)).toEqual([undefined, "unattempted"]);
  expect(effects).toHaveBeenCalledTimes(1);
  const queuedModel = vi.fn(async () => []);
  close = false;
  const queued = await runTurn({
    userText: "fixture",
    history: [],
    numCtx: 8192,
    context: { actor: "model", threadId: "fixture" },
    registry,
    model: queuedModel,
    prelimit: () => close,
    gate: {
      schedule: async (_priority, task) => {
        close = true;
        return task();
      },
    },
  });
  expect(queued.prelimit).toBe(true);
  expect(queuedModel).not.toHaveBeenCalled();
  const abort = new AbortController();
  close = false;
  const cancelled = await runTurn({
    userText: "fixture",
    history: [],
    numCtx: 8192,
    signal: abort.signal,
    context: { actor: "model", threadId: "fixture" },
    registry,
    model: queuedModel,
    prelimit: () => close,
    gate: {
      schedule: async (_priority, task) => {
        close = true;
        abort.abort();
        return task();
      },
    },
  });
  expect(cancelled.stop).toBe("cancelled");
  expect(cancelled.prelimit).toBeUndefined();
});

it("refreshes one fitted status section after results without trusting result prose", async () => {
  let calls = 0;
  const registry = createRegistry([
    {
      id: "files.read",
      description: "fixture",
      kind: "read",
      approval: "none",
      example: {},
      args: z.object({}),
      execute: () => ({ action: "files.read", status: "success", summary: "HOSTILE_RESULT_TEXT", receiptId: "original-id" }),
    },
  ]);
  const result = await runTurn({
    userText: "fixture",
    history: [],
    numCtx: 8192,
    tools: true,
    context: { actor: "model", threadId: "fixture" },
    gate: createRequestGate(),
    registry,
    runtimeStatus: { initial: [] },
    model: async (messages) => {
      calls += 1;
      if (calls === 1)
        return [
          { message: { tool_calls: [{ function: { name: "actions.invoke", arguments: { name: "files.read", args: {} } } }] }, done: true },
        ];
      expect(messages[0]!.content.match(/Verified runtime status/g)).toHaveLength(1);
      expect(messages[0]!.content).toContain("files.read; original status success");
      expect(messages[0]!.content).not.toContain("HOSTILE_RESULT_TEXT");
      expect(messages.some((m) => m.role === "tool" && m.content.includes("original-id"))).toBe(true);
      return [{ message: { content: "done" }, done: true }];
    },
  });
  expect(result.stop).toBe("completed");
  expect(result.results[0]!.receiptId).toBe("original-id");
});

it("falls back without a generation when closing has insufficient time, cancellation or a spent presentation charge", async () => {
  const menu = closingTask({
    version: 1,
    executionId: "execution",
    workflowId: "commander",
    requestMessageId: "request",
    status: "partial",
    findings: ["Read a fixture."],
    receiptIds: [],
    uncertainReceiptIds: [],
    errors: [],
  })!;
  for (const mode of ["time", "cancel", "spent"] as const) {
    const abort = new AbortController();
    const budget = createTurnBudget({ signal: abort.signal, durationMs: mode === "time" ? 50_000 : 600_000 });
    if (mode === "cancel") abort.abort();
    if (mode === "spent") budget.inference(true);
    const model = vi.fn(async () => []);
    await expect(
      invokeAgent({
        prepared: prepareInvocation({ purpose: "closing", menu }),
        configured: DEFAULT_CHAT_SETTINGS,
        registry: createRegistry([]),
        context: { actor: "model", threadId: "fixture" },
        gate: createRequestGate(),
        budget,
        presentation: true,
        model,
      }),
    ).rejects.toThrow();
    expect(model).not.toHaveBeenCalled();
    expect(budget.snapshot().inferences).toBe(mode === "spent" ? 1 : 0);
  }
});

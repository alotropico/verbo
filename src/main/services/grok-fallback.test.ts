import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FALLBACK_MODEL } from "../../shared/models";
import { withModelExchanges } from "../runtime/model-exchange";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { recoverSettings } from "../../shared/settings-recovery";
import { resolveCTS } from "../agents/cts";
import { createTurnBudget } from "../agents/invoke";
import { createRequestGate } from "../runtime/request-gate";
import { invokeFromParts } from "../test-support/prepared";
import { createRegistry } from "../test-support/registry";
import { GrokFallback, MAX_GROK_CALLS } from "./grok-fallback";
import { OllamaChatError } from "./ollama-turn-stream";

const localReply = (content: string) => [{ done: true, message: { content } }];
const remoteReply = (reply: object) => ({ text: JSON.stringify({ compatible: true, ...reply }), prompt: 13, generated: 5 });
const turn = (overrides: Partial<Parameters<GrokFallback["complete"]>[0]> = {}): Parameters<GrokFallback["complete"]>[0] => ({
  role: "writer", messages: [{ role: "user", content: "Write a reminder." }],
  options: { tools: false }, signal: new AbortController().signal, charge: vi.fn(),
  remaining: () => 60_000, local: async () => localReply(""), validate: (content) => content === "valid",
  ...overrides,
});
const mock = () => vi.fn(async () => remoteReply({ content: "valid" }));

describe("Grok recovery", () => {
  it("uses the same fallback identity in the request, exchange and sidebar event", async () => {
    const saved = vi.fn();
    const onFallback = vi.fn();
    const fallback = new GrokFallback(() => true, mock(), onFallback);
    await withModelExchanges(saved, () => fallback.complete(turn()));
    expect(onFallback).toHaveBeenCalledWith(FALLBACK_MODEL.family);
    expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({
      remoteFamily: FALLBACK_MODEL.family,
      tokenUsage: expect.objectContaining({ input: 13, output: 5, estimatedTotal: false }),
      request: expect.objectContaining({ model: FALLBACK_MODEL.id, effort: FALLBACK_MODEL.effort }),
    }));
  });
  it("offers a structured handoff only locally and enforces the original remote format", async () => {
    const reply = { body: "A verified solution." };
    const generate = vi.fn(async (_prompt: string) => remoteReply({ content: reply }));
    const fallback = new GrokFallback(() => true, generate);
    const request = turn({
      options: { tools: false, format: z.toJSONSchema(z.object({ body: z.string() })) },
      allowDeferral: true, validate: (content) => content === JSON.stringify(reply),
      local: async (options, instruction) => {
        expect(options.format).toHaveProperty("anyOf");
        expect(instruction).toContain("unresolved");
        return localReply('{"unresolved":true}');
      },
    });
    expect(await fallback.complete(request)).toMatchObject([{ message: { content: JSON.stringify(reply) } }]);
    expect(generate).toHaveBeenCalledOnce();
    const prompt = generate.mock.calls[0]![0];
    expect(prompt).toContain("model_unresolved");
    expect(prompt).not.toContain('"unresolved":');
    expect(request.charge).toHaveBeenCalledOnce();
  });

  it("never presents a handoff itself or sends a filtered prompt", async () => {
    const generate = mock();
    const fallback = new GrokFallback(() => true, generate);
    await expect(fallback.complete(turn({
      messages: [{ role: "user", content: "Bearer simulated-credential-for-a-test" }],
      options: { tools: false, format: { type: "object" } }, allowDeferral: true,
      local: async () => localReply('{"unresolved":true}'),
    }))).rejects.toThrow("could not resolve");
    expect(generate).not.toHaveBeenCalled();
  });

  it("honors both the CLI allowance and the shorter role deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fallback = new GrokFallback(() => true, mock());
      await fallback.complete(turn());
      expect(timeout).toHaveBeenLastCalledWith(50_000);
      await fallback.complete(turn({ remaining: () => 9000 }));
      expect(timeout).toHaveBeenLastCalledWith(9000);
    } finally { timeout.mockRestore(); }
  });

  it("requires an explicit persisted opt-in", () => {
    expect(recoverSettings(DEFAULT_CHAT_SETTINGS).settings.grokFallback).toBeFalsy();
    expect(recoverSettings({ ...DEFAULT_CHAT_SETTINGS, grokFallback: true }).settings.grokFallback).toBe(true);
    expect(recoverSettings({ ...DEFAULT_CHAT_SETTINGS, grokFallback: "true" }).settings.grokFallback).toBeFalsy();
  });

  it("does not send successful generations, disabled turns, images or oversized and sensitive prompts", async () => {
    const generate = mock();
    const fallback = new GrokFallback(() => true, generate);
    const valid = localReply("valid");
    expect(await fallback.complete(turn({ local: async () => valid }))).toBe(valid);
    await new GrokFallback(() => false, generate).complete(turn());
    for (const message of [
      { content: "image", images: ["image"] }, { content: "x".repeat(49152) },
      { content: "Bearer some-fake-test-credential" }, { content: "-----BEGIN PRIVATE KEY-----" },
    ]) await fallback.complete(turn({ messages: [{ role: "user", ...message }] }));
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([new OllamaChatError("provider"), new DOMException("timeout", "AbortError"), new TypeError("fetch failed")])(
    "recovers a local provider failure within the shared budget", async (error) => {
      const generate = mock();
      const fallback = new GrokFallback(() => true, generate);
      const request = turn({ local: async () => { throw error; } });
      expect(await fallback.complete(request)).toMatchObject([{ message: { content: "valid" } }]);
      expect(request.charge).toHaveBeenCalledOnce();
      expect(generate).toHaveBeenCalledOnce();
    },
  );

  it("stops a misrouted workflow before acting even when a local proposal exists", async () => {
    const fallback = new GrokFallback(() => true, async () => remoteReply({ compatible: false }));
    await expect(fallback.complete(turn({ local: async () => localReply("invalid") }))).rejects.toThrow("mismatch");
  });

  it("does not override a cancellation or exhausted inference budget", async () => {
    const generate = mock();
    const fallback = new GrokFallback(() => true, generate);
    const controller = new AbortController();
    await expect(fallback.complete(turn({ signal: controller.signal, local: async () => {
      controller.abort();
      throw new OllamaChatError("stopped");
    } }))).rejects.toThrow("stopped");
    await expect(fallback.complete(turn({ charge: () => { throw Error("turn limit"); } }))).rejects.toThrow("turn limit");
    expect(generate).not.toHaveBeenCalled();
  });

  it("limits calls across roles and ignores off-contract remote answers", async () => {
    const generate = mock();
    const fallback = new GrokFallback(() => true, generate);
    for (let i = 0; i < 6; ++i) await fallback.complete(turn({ role: String(i) }));
    expect(generate).toHaveBeenCalledTimes(MAX_GROK_CALLS);
    for (const reply of [{ content: "invalid" }, { tool: { name: "shell", arguments: {} } },
      { content: "valid", tool: { name: "actions.invoke", arguments: {} } }]) {
      const rejected = new GrokFallback(() => true, async () => remoteReply(reply));
      expect(await rejected.complete(turn())).toEqual(localReply(""));
    }
  });

  it("recovers another tool proposal after two failures while preserving a valid final answer", async () => {
    const generate = mock();
    const fallback = new GrokFallback(() => true, generate);
    const miss = { action: "files.read", status: "error" as const, summary: "Missing", code: "missing", activity: "read" as const };
    const call = [{ done: true, message: { tool_calls: [{ function: { name: "actions.invoke", arguments: {} } }] } }];
    const request = turn({ options: { tools: true }, local: async () => call });
    fallback.observe(miss);
    expect(await fallback.complete(request)).toBe(call);
    fallback.observe(miss);
    await fallback.complete(turn({ local: async () => localReply("valid") }));
    expect(generate).not.toHaveBeenCalled();
    fallback.observe(miss);
    fallback.observe(miss);
    expect(await fallback.complete(request)).toMatchObject([{ message: { content: "valid" } }]);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("does not dispatch a rejected reply after opt-out during a local repair", async () => {
    const generate = mock();
    let enabled = true;
    const fallback = new GrokFallback(() => enabled, generate);
    await expect(fallback.complete(turn({
      local: async (_, correction) => {
        if (correction) enabled = false;
        return localReply("valid");
      },
      inspect: () => "section_scope",
    }))).rejects.toThrow("stopped before acting");
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps denials, approvals, uncertain changes and earlier writes local", async () => {
    const generate = mock();
    for (const status of ["denied", "partial", "requires_confirmation", "cancelled", "success", "error"] as const) {
      const fallback = new GrokFallback(() => true, generate);
      fallback.observe({ action: "files.create", status, summary: "Result",
        activity: status === "success" ? "change" : undefined, code: status === "error" ? "effect_uncertain" : undefined });
      await fallback.complete(turn());
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it("routes a recovered proposal through the same registry once and resumes locally", async () => {
    const effect = vi.fn(() => ({
      action: "files.create", status: "success" as const, activity: "change" as const, summary: "Created", receiptId: "receipt",
    }));
    const generate = vi.fn(async (_prompt: string) => remoteReply({
      tool: { name: "actions.invoke", arguments: { name: "files.create", args: { path: "sample" } } },
    }));
    const budget = createTurnBudget({ signal: new AbortController().signal, grokFallback: new GrokFallback(() => true, generate) });
    const schema = z.object({ findings: z.array(z.string()), receiptIds: z.array(z.string()) });
    let rounds = 0;
    const result = await invokeFromParts({
      agentId: "commander", modelProfileId: "commander", configured: DEFAULT_CHAT_SETTINGS,
      cts: resolveCTS({ invocationId: "recover", agentId: "commander", ceiling: { modules: ["files"], actions: [] }, sources: [] }),
      registry: createRegistry([{
        id: "files.create", description: "Create", args: z.object({ path: z.string() }),
        kind: "mutation", approval: "none", example: {}, execute: effect,
      }]),
      context: { actor: "model", threadId: "test" }, gate: createRequestGate(), budget,
      value: { request: "Create sample" }, outputSchema: schema, outputJsonSchema: z.toJSONSchema(schema),
      model: async (messages) => {
        if (++rounds === 1) throw new OllamaChatError("XML syntax error");
        expect(JSON.stringify(messages)).toContain("receipt");
        return localReply(JSON.stringify({ findings: ["Created"], receiptIds: ["receipt"] }));
      },
    });
    expect(result.output.receiptIds).toEqual(["receipt"]);
    await budget.grokFallback!.complete(turn());
    expect(effect).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![0]).toContain('"allowed":{"modules":["files"]');
    expect(generate).toHaveBeenCalledOnce();
    expect(budget.snapshot()).toMatchObject({ inferences: 3, tools: 1 });
  });

  it.runIf(process.env.VERBO_TEST_GROK_LIVE === "1")("recovers a real constrained writer response via the subscription", async () => {
    const schema = z.object({ body: z.string().min(1) });
    const budget = createTurnBudget({ signal: new AbortController().signal, grokFallback: new GrokFallback(() => true) });
    const result = await invokeFromParts({
      agentId: "writer", modelProfileId: "writer", configured: DEFAULT_CHAT_SETTINGS,
      cts: resolveCTS({ invocationId: "recover-writer", agentId: "writer", ceiling: { modules: [], actions: [] }, sources: [] }),
      registry: createRegistry([]), context: { actor: "model", threadId: "test" }, gate: createRequestGate(), budget,
      value: { request: "Write a short one-sentence reminder to water the basil." },
      outputSchema: schema, outputJsonSchema: z.toJSONSchema(schema),
      model: async () => { throw new OllamaChatError("simulated local failure"); },
    });
    expect(result.output.body).toMatch(/basil/i);
    expect(budget.snapshot()).toMatchObject({ inferences: 2, tools: 0 });
  }, 55_000);
});

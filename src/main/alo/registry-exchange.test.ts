import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExchangeTrace } from "../../shared/model-exchange";
import { createInvocationPolicy } from "../agents/policy";
import { dispatchModelTool } from "../capabilities/registry";
import { withModelExchanges } from "../runtime/model-exchange";
import type { WebServiceBinding } from "./contracts";

const bridge = vi.hoisted(() => ({ calls: [] as unknown[], fail: false }));
vi.mock("./client", () => ({
  reportAloFailure: vi.fn(),
  aloCallSync: (input: { method: string; args?: { name: string; args: unknown } }): unknown =>
    input.method === "settings.read"
      ? { metadata: [], nodes: [], defaults: [], entries: [] }
      : { ok: true, name: input.args!.name, args: input.args!.args, kind: "read" },
  aloCall: async (input: { method: string; args?: { name: string; args: unknown } }): Promise<unknown> => {
    if (input.method === "catalog")
      return input.args!.name === "platform"
        ? { ok: true, name: "environment.platform", args: { detail: false }, kind: "read" }
        : { ok: true, name: input.args!.name, args: input.args!.args, kind: "read" };
    bridge.calls.push(input);
    if (bridge.fail) throw new Error("Fixture bridge failure");
    return { action: "environment.platform", status: "success", summary: "Windows", data: { platform: "win32" } };
  },
}));
import { createAloRegistry } from "./registry";

afterEach(() => {
  bridge.calls = [];
  bridge.fail = false;
});

describe("production command boundary capture", () => {
  it("records owner canonicalization and defaults separately from submitted arguments", async () => {
    const registry = createAloRegistry();
    const trace: ExchangeTrace[] = [];
    await withModelExchanges(() => {}, () => dispatchModelTool(registry, "actions.invoke", { name: "platform", args: {} }, {
      actor: "model", threadId: "fixture", toolCallId: "tool-owner",
    }), (record) => trace.push(structuredClone(record)));
    expect(trace.find((record) => record.kind === "command_resolution")?.payload).toEqual({ toolCallId: "tool-owner",
      submitted: { name: "platform", args: {} }, resolved: { name: "environment.platform", args: { detail: false } } });
    expect(bridge.calls).toHaveLength(1);
    expect(bridge.calls[0]).toMatchObject({ method: "invoke", name: "environment.platform", args: { detail: false } });
  });
  it("acquires the trusted web binding for unified public search before forwarding", async () => {
    const registry = createAloRegistry();
    const binding: WebServiceBinding = {
      baseUrl: "http://127.0.0.1:8766", apiVersion: "1", serviceInstanceId: "fixture", tokenPath: "fixture-token",
      settingsVersion: "v1", settings: { engines: ["bing"], timeoutMs: 1000 },
    };
    const resolveWebBinding = vi.fn(async () => ({ ok: true as const, binding }));
    await dispatchModelTool(registry, "capabilities.search", { query: "official docs", target: "web" }, {
      actor: "model", threadId: "fixture", resolveWebBinding,
    });
    expect(resolveWebBinding).toHaveBeenCalledOnce();
    expect(bridge.calls[0]).toMatchObject({ method: "tool", context: { webBinding: binding } });
  });

  it("records permanent API and nested domain command parameters/results in actual execution order", async () => {
    const registry = createAloRegistry();
    const trace: ExchangeTrace[] = [];
    const invocation = createInvocationPolicy({
      id: "fixture-invocation",
      agentId: "commander",
      exposed: true,
      allowed: { modules: [], actions: ["environment.platform"] },
      discoverable: { modules: [], actions: [] },
      forbidden: [],
    });
    const args = { name: "environment.platform", args: { detail: false } };
    const result = await withModelExchanges(
      () => {},
      () => dispatchModelTool(registry, "actions.invoke", args, { actor: "model", threadId: "fixture", invocation }),
      (value) => trace.push(structuredClone(value)),
    );
    expect(trace.map((record) => record.kind)).toEqual([
      "capture_started",
      "command_input",
      "command_input",
      "command_resolution",
      "command_output",
      "command_output",
    ]);
    expect(trace[1]).toMatchObject({
      payload: { name: "actions.invoke", args },
      agent: { agentId: "commander", invocationId: invocation.id },
    });
    expect(trace[2]).toMatchObject({ payload: { name: "environment.platform", args: { detail: false } }, parentSpanId: trace[1].spanId });
    expect(trace[3].payload).toMatchObject({ submitted: { name: "environment.platform", args: { detail: false } }, resolved: { name: "environment.platform", args: { detail: false } } });
    expect(trace[4].payload).toEqual({ name: "environment.platform", result });
    expect(trace[5].payload).toEqual({ name: "actions.invoke", result });
    expect(bridge.calls).toHaveLength(1);
    expect(result.status).toBe("success");
  });

  it("captures controller-issued calls and bridge failures without another dispatch", async () => {
    const registry = createAloRegistry();
    bridge.fail = true;
    const trace: ExchangeTrace[] = [];
    const result = await withModelExchanges(
      () => {},
      () => registry.invoke("environment.platform", { exact: "parameters" }, { actor: "user_command", threadId: "fixture" }),
      (value) => trace.push(structuredClone(value)),
    );
    expect(trace.map((record) => record.kind)).toEqual(["capture_started", "command_input", "command_resolution", "command_output"]);
    expect(trace[1].payload).toEqual({ name: "environment.platform", args: { exact: "parameters" } });
    expect(trace[3].payload).toEqual({ name: "environment.platform", result });
    expect(result).toMatchObject({ status: "error", code: "alo_unavailable" });
    expect(bridge.calls).toHaveLength(1);
  });
});

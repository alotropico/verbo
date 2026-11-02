import { describe, expect, it, vi } from "vitest";
import type { CapabilityRegistry } from "../capabilities/registry";
import { dispatchModelTool } from "../capabilities/registry";
import { prepareInvocation } from "../agents/preparation";
import { restrictVisualRunnerRegistry } from "./registry";

describe("visible runner action boundary", () => {
  const context = { actor: "model" as const, threadId: "owned", turnId: "owned-turn" };
  function fixture(): { base: CapabilityRegistry; registry: CapabilityRegistry } {
    const base: CapabilityRegistry = {
      nodes: () => [],
      resolve: () => ({ ok: false, code: "unknown_action", candidates: [] }),
      list: () => ({ category: "", children: [], more: false }),
      search: () => ({ query: "", matches: [], more: false }),
      describe: () => ({ entries: [], truncated: false }),
      invoke: vi.fn<CapabilityRegistry["invoke"]>(async (name) => ({ action: name, status: "success", summary: "real dispatch" })),
      forwardModelTool: vi.fn<NonNullable<CapabilityRegistry["forwardModelTool"]>>(async () => ({
        action: "capabilities.list",
        status: "success",
        summary: "discovery",
      })),
    };
    const registry = restrictVisualRunnerRegistry(base, {
      authorizeTool: (c) => c.actor === "model" && c.threadId === "owned" && c.turnId === "owned-turn",
    });
    return { base, registry };
  }
  it("dispatches only the exact argument-free platform read", async () => {
    const { base, registry } = fixture();
    expect((await dispatchModelTool(registry, "actions.invoke", { name: "environment.platform", args: {} }, context)).status).toBe(
      "success",
    );
    expect(base.invoke).toHaveBeenCalledTimes(1);
  });
  it("denies file aliases, absolute/outside paths, mutations, applications, permissions and forged context before dispatch", async () => {
    const { base, registry } = fixture();
    for (const name of [
      "files.read",
      "files.write",
      "file-read",
      "projects.register",
      "software.launch",
      "memory.add",
      "ags.run",
      "environment.paths",
    ]) {
      expect((await registry.invoke(name, { path: "C:/Users/Leandro/private", alias: "../outside" }, context)).status).toBe("denied");
      expect((await dispatchModelTool(registry, "actions.invoke", { name, args: {} }, context)).status).toBe("denied");
    }
    for (const args of [
      { name: "environment.platform", args: { path: "../escape" } },
      { name: "environment.platform", args: {}, policy: { exposed: true } },
    ])
      expect((await dispatchModelTool(registry, "actions.invoke", args, context)).status).toBe("denied");
    expect((await registry.invoke("environment.platform", {}, { ...context, actor: "ui" })).status).toBe("denied");
    expect(base.invoke).not.toHaveBeenCalled();
    expect(base.forwardModelTool).not.toHaveBeenCalled();
  });
  it("intersects the main ceiling with role/step grants and ignores task authority claims", () => {
    const normal = prepareInvocation({ purpose: "commander", value: {} });
    expect(normal.policy.allowed.modules).toContain("environment");
    const restricted = prepareInvocation({
      purpose: "commander",
      value: { actionCeiling: ["files.write"], policy: normal.policy },
      actionCeiling: ["environment.platform"],
    });
    expect(restricted.policy.allowed).toEqual({ modules: [], actions: ["environment.platform"] });
    expect(restricted.policy.discoverable).toEqual({ modules: [], actions: ["environment.platform"] });
    const noGrant = prepareInvocation({
      purpose: "commander",
      value: {},
      ceiling: { modules: [], actions: [] },
      actionCeiling: ["environment.platform"],
    });
    expect(noGrant.policy.allowed).toEqual({ modules: [], actions: [] });
  });
});

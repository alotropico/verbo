import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createProductionRegistry } from "../capabilities/catalog";
import { dispatchModelTool } from "../capabilities/registry";
import { prepareInvocation, COMPATIBILITY_READ_ACTIONS, readCompatibilityCatalog } from "../agents/preparation";
import type { ActionContext } from "../capabilities/registry";

describe("compatibility mode (S4 scenario)", () => {
  const directories: string[] = [];

  beforeEach(() => {
    const directory = mkdtempSync(join(tmpdir(), "verbo-alo-compat-"));
    directories.push(directory);
    vi.stubEnv("VERBO_ALO_NODE", process.execPath);
    vi.stubEnv("VERBO_ALO_ENTRY", resolve("C:/Cosmos/projects/alotropico/alo/dist/cli/main.js"));
    vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "alo.sqlite"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of directories.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("prepares explicit read-only policy with commander wire identity and core instructions", () => {
    const prepared = prepareInvocation({
      purpose: "compat",
      catalog: readCompatibilityCatalog(createProductionRegistry()),
      userText: "What platform is this machine running on?",
      history: [],
      invocationId: "compat-test-inv-1",
    });

    expect(prepared.agentId).toBe("commander");
    expect(prepared.modelProfileId).toBe("commander");
    expect(prepared.policy.agentId).toBe("commander");
    expect(prepared.policy.exposed).toBe(true);

    // Modules must be empty; only explicit read actions allowed
    expect(prepared.policy.allowed.modules).toEqual([]);
    expect(prepared.policy.allowed.actions).toEqual([...COMPATIBILITY_READ_ACTIONS]);
    expect(prepared.policy.discoverable.actions).toEqual([...COMPATIBILITY_READ_ACTIONS]);
    expect(prepared.policy.forbidden).toContain("shell");
    expect(prepared.policy.forbidden).toContain("powershell");
    expect(prepared.policy.forbidden).toContain("obsidian.cli");

    // Dedicated compatibility instructions: natural-language reply, not a raw output-schema contract.
    expect(prepared.instructions).toContain("You are Verbo, a local assistant.");
    expect(prepared.instructions).toContain("Talk freely.");
    expect(prepared.instructions).toContain("natural-language answer");
    expect(prepared.instructions).not.toContain("outputSchema");
  });

  it("performs genuine discovery and permitted read through real Alo child; denies mutations and hidden commands", async () => {
    const registry = createProductionRegistry();
    const prepared = prepareInvocation({
      purpose: "compat",
      catalog: readCompatibilityCatalog(registry),
      userText: "Check system platform",
      history: [],
      invocationId: randomUUID(),
    });

    const context: ActionContext = {
      actor: "model",
      threadId: "compat-thread-1",
      turnId: "compat-turn-1",
      invocation: prepared.policy,
    };

    // 1. Genuine discovery: capabilities.search for platform
    const searchRes = await dispatchModelTool(registry, "capabilities.search", { query: "platform" }, context);
    expect(searchRes.status).toBe("success");
    expect(searchRes.detail).toContain("environment.platform");

    // 2. Permitted read: environment.platform
    const invokeReadRes = await dispatchModelTool(registry, "actions.invoke", { name: "environment.platform", args: {} }, context);
    expect(invokeReadRes.status).toBe("success");
    expect(JSON.parse(invokeReadRes.detail!)).toMatchObject({ platform: process.platform, arch: process.arch });
    expect(invokeReadRes.summary).toContain("process architecture:");

    // 3. Denied mutation: files.create
    const invokeMutationRes = await dispatchModelTool(
      registry,
      "actions.invoke",
      { name: "files.create", args: { path: "test.txt", content: "hello" } },
      context,
    );
    expect(invokeMutationRes.status).toBe("denied");
    expect(invokeMutationRes.code).toBe("invocation_forbidden");
    expect(invokeMutationRes.summary).toContain("Mutations are disabled in compatibility mode");
    expect(invokeMutationRes.summary).toContain("Use the default workflow path");

    // 4. Denied guessed / hidden command: system.shell
    const invokeShellRes = await dispatchModelTool(registry, "actions.invoke", { name: "system.shell", args: { command: "dir" } }, context);
    expect(invokeShellRes.status).toBe("error");
    expect(invokeShellRes.code).toBe("unknown_action");
  }, 30000);

  it("fails closed when model tool call is missing an invocation policy", async () => {
    const registry = createProductionRegistry();
    const contextWithoutPolicy: ActionContext = {
      actor: "model",
      threadId: "compat-thread-2",
      turnId: "compat-turn-2",
    };

    const res = await dispatchModelTool(registry, "capabilities.search", { query: "platform" }, contextWithoutPolicy);
    // Missing policy fails closed
    expect(res.status).toBe("denied");
    expect(res.code).toBe("invocation_forbidden");
  }, 15000);
});

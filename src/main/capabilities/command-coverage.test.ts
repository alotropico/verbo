import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { globalAlo } from "../alo/global-runtime.mjs";
import { COMMAND_COVERAGE_MAP } from "./coverage-map";
import { COVERAGE_CASES, EXECUTABLE_CASES, createCaseEnv, observedCaseActions } from "./coverage-cases";
import { validateCoverageJoin, validateCoverageSemantics } from "./coverage-join";
import { computeWorkflowSurface } from "./coverage-surface";
import { MODEL_CASES, REQUIRED_MODEL_CLASSES } from "../acceptance/model-cases";
import { createProductionRegistry } from "./catalog";
import { dispatchModelTool } from "./registry";
import { aloCallSync } from "../alo/client";
import { aloContext } from "../alo/context";
import { createWorkflowRegistry } from "../workflows/registry";
import { resolveCTS } from "../agents/cts";
import { COMPATIBILITY_READ_ACTIONS } from "../agents/preparation/contracts";
import { createInvocationPolicy } from "../agents/policy";

const directories: string[] = [];

function setupAloSubprocess(): {
  profilePath: string;
  scopeDir: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "verbo-coverage-"));
  directories.push(directory);
  const profilePath = join(directory, "alo.sqlite");
  const scopeDir = join(directory, "vault");
  mkdirSync(scopeDir, { recursive: true });

  const runtime = globalAlo();
  vi.stubEnv("VERBO_ALO_NODE", runtime.node);
  vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
  vi.stubEnv("VERBO_ALO_PROFILE", profilePath);

  // Register a writable scope
  aloCallSync({
    method: "settings.scopes.apply",
    context: { actor: "ui", threadId: "coverage-fixture" },
    args: {
      removeIds: [],
      updates: [],
      additions: [
        {
          alias: "scope",
          path: scopeDir,
          read: true,
          write: true,
          defaultSave: true,
        },
      ],
    },
  });

  return { profilePath, scopeDir };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("command coverage map and surface classification (Slice 11 / D-16)", () => {
  it("joins 1:1 with the active Alo catalog without gaps", () => {
    // The shared test fixture already supplies a fresh isolated Alo profile. This catalog-only
    // assertion needs no writable scope or extra process to register one before reading settings.
    const settings = aloCallSync({
      method: "settings.read",
      context: { actor: "ui", threadId: "coverage-read" },
    }) as {
      entries: Array<{ id: string; kind: string; description: string; approval: string }>;
    };

    const catalogCommands = settings.entries.filter((e) => e.kind !== "category");
    expect(catalogCommands).toHaveLength(50);

    const catalogIds = new Set(catalogCommands.map((e) => e.id));
    const mappedIds = new Set(COMMAND_COVERAGE_MAP.map((e) => e.id));

    // Every catalog command must be mapped in the coverage map
    for (const id of catalogIds) {
      expect(mappedIds.has(id), `Catalog command ${id} must be in COMMAND_COVERAGE_MAP`).toBe(true);
    }

    // Every mapped command must exist in the active catalog
    for (const id of mappedIds) {
      expect(catalogIds.has(id), `Coverage command ${id} must exist in Alo catalog`).toBe(true);
    }

    expect(COMMAND_COVERAGE_MAP).toHaveLength(50);

    // Verify family distribution across the 8 families
    const families = new Set(COMMAND_COVERAGE_MAP.map((e) => e.family));
    expect(Array.from(families).sort()).toEqual(["ags", "environment", "files", "memory", "obsidian", "projects", "software", "web"]);
  });

  it("strictly isolates human-only commands from all workflow model steps", () => {
    setupAloSubprocess();
    const registry = createProductionRegistry();
    const wfRegistry = createWorkflowRegistry();

    const humanOnlyIds = ["obsidian.help", "obsidian.cli"];

    // 1. Check all workflow steps
    for (const card of wfRegistry.cards()) {
      const wf = wfRegistry.get(card.id, card.version);
      for (const step of wf.steps) {
        if (step.type === "agent" && step.agentId === "commander") {
          const cts = resolveCTS({
            invocationId: `${wf.id}.${step.id}`,
            agentId: "commander",
            workflow: wf.context,
            step: step.context,
            capabilities: step.capabilities,
            sources: [],
            ceiling: {
              modules: registry
                .nodes()
                .filter((n) => !n.id.includes("."))
                .map((n) => n.id),
              actions: [],
            },
          });

          for (const hiddenId of humanOnlyIds) {
            expect(cts.policy.allowed.actions).not.toContain(hiddenId);
            expect(cts.policy.discoverable.actions).not.toContain(hiddenId);
          }
        }
      }
    }

    // 2. Check compat step
    const compatCts = resolveCTS({
      invocationId: "compat.compat",
      agentId: "commander",
      capabilities: { mode: "replace", actions: [...COMPATIBILITY_READ_ACTIONS] },
      sources: [],
      ceiling: {
        modules: [],
        actions: [...COMPATIBILITY_READ_ACTIONS],
      },
    });
    for (const hiddenId of humanOnlyIds) {
      expect(compatCts.policy.allowed.actions).not.toContain(hiddenId);
      expect(compatCts.policy.discoverable.actions).not.toContain(hiddenId);
    }

    // 3. Confirm invoke rejection for human-only commands under model policy
    const context = {
      actor: "model" as const,
      threadId: "test-thread",
      invocation: createInvocationPolicy({
        id: "human-only-test",
        agentId: "commander",
        exposed: true,
        allowed: { modules: ["environment", "obsidian"], actions: [] },
        discoverable: { modules: ["environment", "obsidian"], actions: [] },
        forbidden: [],
      }),
    };

    const helpRes = aloCallSync({
      method: "catalog",
      args: { operation: "admit", name: "obsidian.help", args: {} },
      context: aloContext(context),
    }) as { ok?: boolean; result?: { code?: string } };
    expect(helpRes.ok).toBe(false);
  });

  it("executes deterministic fixtures for environment, files, projects, ags and memory", async () => {
    const { scopeDir } = setupAloSubprocess();
    const registry = createProductionRegistry();

    const policy = createInvocationPolicy({
      id: "coverage-suite",
      agentId: "commander",
      exposed: true,
      allowed: {
        modules: ["environment", "files", "projects", "software", "ags", "memory", "web"],
        actions: [],
      },
      discoverable: {
        modules: ["environment", "files", "projects", "software", "ags", "memory", "web"],
        actions: [],
      },
      forbidden: [],
    });
    const context = { actor: "model" as const, threadId: "coverage-run", invocation: policy };

    // 1. Environment
    const envPaths = await dispatchModelTool(registry, "actions.invoke", { name: "environment.paths", args: {} }, context);
    expect(envPaths.status).toBe("success");
    const envPlatform = await dispatchModelTool(registry, "actions.invoke", { name: "environment.platform", args: {} }, context);
    expect(envPlatform.status).toBe("success");
    expect(envPlatform.detail).toContain(platform());

    // 2. Files queries and mutations
    const fileCreate = await dispatchModelTool(
      registry,
      "actions.invoke",
      { name: "files.create", args: { path: "scope:/note.md", kind: "file", content: "Alpha note content" } },
      context,
    );
    expect(fileCreate.status).toBe("success");

    const fileRead = await dispatchModelTool(registry, "actions.invoke", { name: "files.read", args: { path: "scope:/note.md" } }, context);
    expect(fileRead.status).toBe("success");
    expect(fileRead.detail).toContain("Alpha note content");

    const fileStat = await dispatchModelTool(
      registry,
      "actions.invoke",
      { name: "files.stat", args: { paths: ["scope:/note.md"] } },
      context,
    );
    expect(fileStat.status).toBe("success");

    const fileHash = await dispatchModelTool(
      registry,
      "actions.invoke",
      { name: "files.hash", args: { paths: ["scope:/note.md"] } },
      context,
    );
    expect(fileHash.status).toBe("success");

    const fileSummary = await dispatchModelTool(registry, "actions.invoke", { name: "files.summary", args: { root: "scope:" } }, context);
    expect(fileSummary.status).toBe("success");

    const fileList = await dispatchModelTool(registry, "actions.invoke", { name: "files.list", args: { root: "scope:" } }, context);
    expect(fileList.status).toBe("success");
    expect(fileList.detail).toContain("scope:/note.md");

    // 3. Projects
    // Create dummy package.json in scopeDir
    writeFileSync(join(scopeDir, "package.json"), JSON.stringify({ name: "proj-alpha" }), "utf8");
    aloCallSync({
      method: "settings.projects.add",
      context: { actor: "ui", threadId: "test" },
      args: { alias: "proj-alpha", path: scopeDir },
    });

    const projList = await dispatchModelTool(registry, "actions.invoke", { name: "projects.list", args: {} }, context);
    expect(projList.status).toBe("success");
    expect(projList.detail).toContain("proj-alpha");

    const projInspect = await dispatchModelTool(
      registry,
      "actions.invoke",
      { name: "projects.inspect", args: { project: "proj-alpha" } },
      context,
    );
    expect(projInspect.status).toBe("success");

    // 4. Memory lifecycle
    const memAdd = await dispatchModelTool(
      registry,
      "actions.invoke",
      {
        name: "memory.add",
        args: {
          text: "Prefers short replies",
          scope: "global",
          inclusion: "always",
          audiences: ["commander", "conversational"],
        },
      },
      context,
    );
    expect(memAdd.status).toBe("success");

    const memList = await dispatchModelTool(registry, "actions.invoke", { name: "memory.list", args: {} }, context);
    expect(memList.status).toBe("success");
    expect(memList.detail).toContain("Prefers short replies");

    // 5. AGS inspection
    mkdirSync(join(scopeDir, ".agents"), { recursive: true });
    writeFileSync(join(scopeDir, ".agents", "ags.yaml"), "format: 6.0.1\nhost: verbo\nagsVersion: 6.0.1\n", "utf8");
    aloCallSync({
      method: "settings.ags-hosts.add",
      context: { actor: "ui", threadId: "test" },
      args: { alias: "host-alpha", path: scopeDir },
    });

    const agsHosts = await dispatchModelTool(registry, "actions.invoke", { name: "ags.hosts", args: {} }, context);
    expect(agsHosts.status).toBe("success");
    expect(agsHosts.detail).toContain("host-alpha");

    const agsInspect = await dispatchModelTool(registry, "actions.invoke", { name: "ags.inspect", args: { host: "host-alpha" } }, context);
    expect(agsInspect.status).toBe("success");
  }, 30000);
});

describe("executable command cases (D-16, R-10)", () => {
  for (const testCase of EXECUTABLE_CASES) {
    it(`${testCase.id}: ${testCase.actions.join(", ")}`, async () => {
      const env = createCaseEnv(testCase.id);
      try {
        await testCase.run(env);
      } finally {
        await env.dispose();
      }
    }, 180_000);
  }
});

// Must stay last: it judges which cases the preceding tests actually executed and observed.
describe("command coverage join", () => {
  it("covers every supported action with an executed, observed fixture case", () => {
    setupAloSubprocess();
    const settings = aloCallSync({
      method: "settings.read",
      context: { actor: "ui", threadId: "coverage-join" },
    }) as { entries: Array<{ id: string; kind: string }> };
    const catalogIds = new Set(settings.entries.filter((e) => e.kind !== "category").map((e) => e.id));
    const problems = validateCoverageJoin({
      entries: COMMAND_COVERAGE_MAP,
      cases: COVERAGE_CASES,
      observed: observedCaseActions,
      catalogIds,
    });
    expect(problems).toEqual([]);
  });

  it("matches the declared surface to the real workflow definitions and compatibility policy, and links real-model cases", () => {
    setupAloSubprocess();
    const registry = createProductionRegistry();
    const settings = aloCallSync({
      method: "settings.read",
      context: { actor: "ui", threadId: "coverage-surface" },
    }) as { entries: Array<{ id: string; kind: string }> };
    const actionIds = settings.entries.filter((e) => e.kind !== "category").map((e) => e.id);
    const problems = validateCoverageSemantics({
      entries: COMMAND_COVERAGE_MAP,
      cases: COVERAGE_CASES,
      computedSteps: computeWorkflowSurface(registry, actionIds),
      modelCaseIds: new Set(MODEL_CASES.map((modelCase) => modelCase.id)),
    });
    expect(problems).toEqual([]);
    expect(new Set(MODEL_CASES.map((modelCase) => modelCase.id)).size).toBe(MODEL_CASES.length);
    for (const [family, classes] of Object.entries(REQUIRED_MODEL_CLASSES))
      for (const behaviorClass of classes)
        expect(
          MODEL_CASES.some((modelCase) => modelCase.family === family && modelCase.behaviorClass === behaviorClass),
          `${family}/${behaviorClass}`,
        ).toBe(true);
    // The compatibility surface never contains a process, launch or write action.
    const compat = COMMAND_COVERAGE_MAP.filter((entry) => entry.steps.includes("compat"));
    expect(compat.length).toBeGreaterThan(0);
    for (const entry of compat) {
      expect(entry.effect).toBe("read");
      expect(entry.approval).toBe("none");
    }
  });
});

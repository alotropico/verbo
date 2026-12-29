import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalAlo } from "../alo/global-runtime.mjs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createProductionRegistry } from "../capabilities/catalog";
import { dispatchModelTool } from "../capabilities/registry";
import {
  COMPATIBILITY_READ_ACTIONS,
  prepareInvocation,
  readCompatibilityCatalog,
  validateCompatibilityActions,
} from "../agents/preparation";
import { aloCallSync } from "../alo/client";
import { createInvocationPolicy, permitsCommand, withInvocation } from "../agents/policy";

describe("compatibility process authority (R-01)", () => {
  const directories: string[] = [];
  let directory: string;
  let profile: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "verbo-compat-authority-"));
    directories.push(directory);
    profile = join(directory, "alo.sqlite");
    const runtime = globalAlo();
    vi.stubEnv("VERBO_ALO_NODE", runtime.node);
    vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
    vi.stubEnv("VERBO_ALO_PROFILE", profile);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("original probe: the static allowlist and policy no longer grant ags.check", () => {
    expect(COMPATIBILITY_READ_ACTIONS).not.toContain("ags.check");
    const prepared = prepareInvocation({ purpose: "compat", userText: "Check my AGS host", invocationId: "review-compat" });
    withInvocation(prepared.policy, () => expect(permitsCommand("ags.check")).toBe(false));
  });

  it("grants only catalog-proven read handlers and fails closed on missing or inconsistent metadata", () => {
    const catalog = readCompatibilityCatalog(createProductionRegistry());
    expect(catalog).toBeDefined();
    const surface = validateCompatibilityActions(catalog);
    expect(surface.denied).toEqual([]);
    expect(surface.allowed).toEqual([...COMPATIBILITY_READ_ACTIONS]);
    for (const id of surface.allowed) {
      const metadata = catalog!.metadata.find((entry) => entry.id === id)!;
      expect(metadata.effect).toBe("read");
      expect(metadata.execution.type).toBe("handler");
    }
    // ags.check really is a read-kind process command, so kind alone could never be enough.
    const check = catalog!.metadata.find((entry) => entry.id === "ags.check")!;
    expect(check.execution.type).toBe("process");
    expect(catalog!.entries.length).toBeGreaterThan(0);

    const asProcess = {
      metadata: catalog!.metadata.map((entry) =>
        entry.id === "files.read" ? { ...entry, execution: { type: "process" as const, process: "x" } } : entry,
      ),
      entries: catalog!.entries,
    };
    expect(validateCompatibilityActions(asProcess).denied).toEqual([{ id: "files.read", reason: "execution is process" }]);
    const launches = {
      metadata: catalog!.metadata.map((entry) => (entry.id === "files.list" ? { ...entry, effect: "launch" as const } : entry)),
      entries: catalog!.entries,
    };
    expect(validateCompatibilityActions(launches).denied).toEqual([{ id: "files.list", reason: "effect is launch" }]);
    const missing = { metadata: catalog!.metadata.filter((entry) => entry.id !== "files.stat"), entries: catalog!.entries };
    expect(validateCompatibilityActions(missing).denied).toEqual([{ id: "files.stat", reason: "missing command metadata" }]);
    const approval = {
      metadata: catalog!.metadata,
      entries: catalog!.entries.map((entry) => (entry.id === "files.hash" ? { ...entry, approval: "required" } : entry)),
    };
    expect(validateCompatibilityActions(approval).denied).toEqual([{ id: "files.hash", reason: "approval is required" }]);
    expect(validateCompatibilityActions(undefined).allowed).toEqual([]);
  });

  it.runIf(process.platform === "win32")(
    "denies ags.check before dispatch under compatibility while the same fixture runs under a workflow policy",
    async () => {
      const marker = join(directory, "marker.txt");
      const executable = join(directory, "ags.cmd");
      writeFileSync(executable, `@echo off\r\necho ran>>"${marker}"\r\n`);
      const host = join(directory, "host");
      mkdirSync(join(host, ".agents"), { recursive: true });
      writeFileSync(join(host, ".agents", "ags.yaml"), "format: 2\nhost: verbo\nagsVersion: 6.0.1\n");
      const ui = { actor: "ui" as const, threadId: "compat-setup" };
      aloCallSync({ method: "settings.ags-hosts.add", context: ui, args: { alias: "fixture-host", path: host } });
      const saved = aloCallSync({ method: "settings.ags-check.save", context: ui, args: { path: executable } }) as { ok?: boolean };
      expect(saved.ok).toBe(true);

      const registry = createProductionRegistry();
      const invoke = (policy: ReturnType<typeof createInvocationPolicy>, thread: string): ReturnType<typeof dispatchModelTool> =>
        dispatchModelTool(
          registry,
          "actions.invoke",
          { name: "ags.check", args: { host: "fixture-host" } },
          { actor: "model", threadId: thread, turnId: `${thread}-turn`, invocation: policy },
        );
      const receipts = (): number => {
        const database = new DatabaseSync(profile, { readOnly: true });
        try {
          return (database.prepare("SELECT COUNT(*) AS count FROM command_receipts").get() as { count: number }).count;
        } finally {
          database.close();
        }
      };

      // Positive control: the very same executable and host run when a policy legitimately grants ags.
      const workflowPolicy = createInvocationPolicy({
        id: randomUUID(),
        agentId: "commander",
        exposed: true,
        allowed: { modules: ["ags"], actions: [] },
        discoverable: { modules: ["ags"], actions: [] },
        forbidden: [],
      });
      const control = await invoke(workflowPolicy, "compat-control");
      expect(control.status).toBe("success");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      const receiptsBefore = receipts();

      const compat = prepareInvocation({
        purpose: "compat",
        catalog: readCompatibilityCatalog(registry),
        userText: "Run the AGS check",
        invocationId: randomUUID(),
      });
      const denied = await invoke(compat.policy, "compat-denied");
      expect(denied.status).toBe("denied");
      expect(denied.code).toBe("invocation_forbidden");
      expect(existsSync(marker)).toBe(false);
      expect(receipts()).toBe(receiptsBefore);
      expect(compat.policy.discoverable.actions).not.toContain("ags.check");

      // Discovery still works for permitted reads and does not advertise the process command.
      const found = await dispatchModelTool(
        registry,
        "capabilities.search",
        { query: "platform" },
        { actor: "model", threadId: "compat-search", invocation: compat.policy },
      );
      expect(found.status).toBe("success");
      expect(found.detail).toContain("environment.platform");
      const hidden = await dispatchModelTool(
        registry,
        "capabilities.search",
        { query: "ags check" },
        { actor: "model", threadId: "compat-search-hidden", invocation: compat.policy },
      );
      expect(hidden.detail ?? "").not.toContain("ags.check");

      // Guessed hidden ids, writes and launches are never dispatched.
      for (const name of ["projects.open", "files.create", "system.shell"]) {
        const result = await dispatchModelTool(
          registry,
          "actions.invoke",
          { name, args: {} },
          { actor: "model", threadId: "compat-guess", invocation: compat.policy },
        );
        expect(["denied", "error"]).toContain(result.status);
      }
      expect(existsSync(marker)).toBe(false);

      // Missing catalog evidence grants nothing, but plain conversation is still prepared.
      const noCatalog = prepareInvocation({ purpose: "compat", userText: "Hello", invocationId: randomUUID() });
      expect(noCatalog.policy.allowed.actions).toEqual([]);
      const refused = await dispatchModelTool(
        registry,
        "actions.invoke",
        { name: "environment.platform", args: {} },
        { actor: "model", threadId: "compat-none", invocation: noCatalog.policy },
      );
      expect(refused.status).toBe("denied");
    },
    90000,
  );
});

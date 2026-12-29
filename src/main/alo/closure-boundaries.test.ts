import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalAlo } from "./global-runtime.mjs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProjectProcessOwner } from "../platform/project-process-owner";
import { configureProcessOwner } from "./process-owner-binding";
import { aloData, aloDataAsync } from "./data-client";
import { createRootStore } from "../db/registered-roots";
import { createScopeStore } from "../db/scopes";
import { registryForDatabase } from "../capabilities/catalog";
import { createInvocationPolicy, type InvocationPolicy } from "../agents/policy";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { decideOperation } from "../files/mutation-plan";
import type { EntitySettings } from "../../shared/application-registration";
import { notePolicyResolutionSchema, type NotePolicyResolution } from "../../shared/note-policy";

const owners: ReturnType<typeof createProjectProcessOwner>[] = [],
  databases: DatabaseSync[] = [];
afterEach(async () => {
  configureProcessOwner();
  for (const owner of owners.splice(0)) await owner.shutdown();
  for (const db of databases.splice(0)) db.close();
  vi.unstubAllEnvs();
});
function fixture(): { root: string; database: DatabaseSync } {
  const root = mkdtempSync(join(tmpdir(), "verbo-closure-boundary-"));
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateDatabase(database, VERBO_MIGRATIONS);
  database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Fixture',1,1)").run();
  const runtime = globalAlo();
  vi.stubEnv("VERBO_ALO_NODE", runtime.node);
  vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
  vi.stubEnv("VERBO_ALO_PROFILE", join(root, "alo.sqlite"));
  return { root, database };
}
describe("closure owner boundaries", () => {
  it("requires actual approval before a configured start/stop and never replays a decision", async () => {
    const { root, database } = fixture();
    writeFileSync(join(root, "dev.cjs"), "require('node:fs').appendFileSync('started','once\\n'); setInterval(()=>{},1000)");
    expect(createRootStore(database, "registered_projects", "project").add("fixture", root).ok).toBe(true);
    const project = aloData<EntitySettings>("settings.entities.read").projects[0]!;
    expect(
      aloData<{ ok: boolean }>("settings.project-preferences.save", {
        id: project.id,
        name: "Fixture",
        aliases: [],
        enabled: true,
        defaultApplicationId: null,
        favoriteApplicationIds: [],
        developmentProcesses: [{ name: "dev", executable: process.execPath, argv: ["dev.cjs"] }],
      }),
    ).toMatchObject({ ok: true });
    const owner = createProjectProcessOwner({ directory: join(root, "owner") });
    owners.push(owner);
    configureProcessOwner(() => owner.binding());
    const before = vi.fn<NonNullable<InvocationPolicy["ledger"]>["before"]>(() => ({
      id: randomUUID(),
      receiptId: randomUUID(),
    }));
    const registry = registryForDatabase(database),
      invocation = createInvocationPolicy({
        id: "process-fixture",
        agentId: "commander",
        exposed: true,
        allowed: { modules: ["projects"], actions: [] },
        discoverable: { modules: ["projects"], actions: [] },
        forbidden: [],
        ledger: { before, after: () => {} },
      });
    const invoke = (args: Record<string, unknown>): ReturnType<typeof registry.invoke> =>
      registry.invoke(
        "projects.cli",
        { tier: "process-control", project: "fixture", ...args },
        { actor: "model", threadId: "thread", invocation },
      );
    const decide = (operationId: string, decision: "approve" | "deny"): ReturnType<typeof decideOperation> =>
      decideOperation({ database, operationId, threadId: "thread", decision });
    const denied = await invoke({ script: "dev" });
    expect(before.mock.calls[0]?.[2]).toBe("mutation");
    expect(denied.status).toBe("requires_confirmation");
    expect(existsSync(join(root, "started"))).toBe(false);
    expect((await decide(denied.operationId!, "deny")).status).toBe("denied");
    expect(existsSync(join(root, "started"))).toBe(false);
    const pending = await invoke({ script: "dev" });
    expect(pending.status).toBe("requires_confirmation");
    const started = await decide(pending.operationId!, "approve");
    expect(started.status).toBe("success");
    await vi.waitFor(() => expect(readFileSync(join(root, "started"), "utf8")).toBe("once\n"));
    const handleId = (started.data as { handleId: string }).handleId;
    expect(handleId).toBeTruthy();
    expect((await decide(pending.operationId!, "approve")).status).not.toBe("success");
    expect(readFileSync(join(root, "started"), "utf8")).toBe("once\n");
    const stop = await invoke({ processAction: "stop", handleId });
    expect(stop.status).toBe("requires_confirmation");
    expect((await decide(stop.operationId!, "approve")).data).toMatchObject({ state: "stopped", handleId });
  }, 30000);
  it("resolves explicit/saved/native note policy, persists choices, and rejects unsafe or invalid paths/templates", async () => {
    const { root, database } = fixture();
    mkdirSync(join(root, "Inbox"));
    mkdirSync(join(root, "Templates"));
    mkdirSync(join(root, ".obsidian"));
    writeFileSync(join(root, "Templates/task.md"), "# {{title}}\n\n- [ ] {{body}}\n");
    expect(
      createScopeStore(database).apply({
        removeIds: [],
        updates: [],
        additions: [{ alias: "garden", path: root, read: true, write: true, defaultSave: false, kind: "obsidian" }],
      }).ok,
    ).toBe(true);
    const vault = createScopeStore(database)
      .list()
      .find((scope) => scope.alias === "garden")!;
    const resolvePolicy = async (args: Record<string, unknown> = {}): Promise<NotePolicyResolution> =>
      notePolicyResolutionSchema.parse(await aloDataAsync("settings.note-policy.resolve", { vault: vault.id, ...args }));
    expect(await resolvePolicy()).toMatchObject({ ok: false, code: "note_policy_missing" });
    writeFileSync(join(root, ".obsidian/app.json"), JSON.stringify({ newFileLocation: "folder", newFileFolderPath: "Inbox" }));
    expect(await resolvePolicy()).toMatchObject({ ok: true, policy: { folder: "Inbox", origin: "vault-native" } });
    expect(
      await aloDataAsync("settings.note-policy.save", { vaultId: vault.id, folder: "Inbox", template: "Templates/task.md" }),
    ).toMatchObject({ ok: true });
    expect(await resolvePolicy()).toMatchObject({
      ok: true,
      policy: { folder: "Inbox", origin: "saved", templateId: "Templates/task.md" },
    });
    expect(await resolvePolicy({ folder: "/" })).toMatchObject({ ok: true, policy: { folder: "", origin: "explicit" } });
    for (const args of [{ folder: "../escape" }, { folder: "Missing" }, { template: "Templates/missing.md" }])
      expect(await resolvePolicy(args)).toMatchObject({ ok: false, code: "note_policy_invalid" });
    writeFileSync(join(root, "Templates/bad.md"), "---\ndue: {{date}}\n---\n{{body}}");
    expect(await resolvePolicy({ template: "Templates/bad.md" })).toMatchObject({ ok: false });
  }, 30000);
});

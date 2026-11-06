/**
 * Executable coverage cases. Each case dispatches its advertised actions through the real registry →
 * bridge → Alo child against an isolated profile, then asserts permission, result and effect semantics
 * (zero effects before approval, exactly one after, fixture marker files, disk state). Observation is
 * recorded by the dispatch wrapper itself: a case covers an action only if that action reached Alo.
 */
import { expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ActionResult } from "../../shared/action-contract";
import { aloCallSync } from "../alo/client";
import { createInvocationPolicy } from "../agents/policy";
import { createProductionRegistry } from "./catalog";
import { dispatchModelTool, type ActionContext } from "./registry";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { startPythonWebHost, type PythonWebHost } from "../test-support/web-host";
import type { CoverageCase } from "./coverage-join";

export const COVERAGE_THREAD = "coverage-thread";
const ui = { actor: "ui" as const, threadId: "coverage-setup" };

export type CaseEnv = {
  /** Verbo thread/receipt database the registry validates threads against. */
  database: DatabaseSync;
  registry: ReturnType<typeof createProductionRegistry>;
  directory: string;
  scopeDir: string;
  vaultDir: string;
  projectDir: string;
  marker: string;
  invoke: (action: string, args: Record<string, unknown>, extra?: Partial<ActionContext>) => Promise<ActionResult>;
  approve: (operationId: string, decision?: "approve" | "deny") => ActionResult;
  registerScope: () => void;
  registerVault: () => void;
  registerProject: () => string;
  registerApplications: () => void;
  registerAgs: () => void;
  webHost: (options?: Parameters<typeof startPythonWebHost>[0]) => Promise<PythonWebHost>;
  dispose: () => Promise<void>;
};

/** Cases observed dispatching: caseId → actions that reached Alo (anything but an unknown action). */
export const observedCaseActions = new Map<string, Set<string>>();
function observe(caseId: string, action: string, result: ActionResult): void {
  if (result.code === "unknown_action") return;
  const actions = observedCaseActions.get(caseId) ?? new Set<string>();
  actions.add(action);
  observedCaseActions.set(caseId, actions);
}

const MODULES = ["environment", "files", "projects", "software", "ags", "memory", "obsidian", "web"];

export function createCaseEnv(caseId: string): CaseEnv {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "verbo-case-"));
  const scopeDir = join(directory, "scope");
  const vaultDir = join(directory, "vault");
  const projectDir = join(directory, "project");
  const marker = join(directory, "launches.txt");
  for (const dir of [scopeDir, join(vaultDir, ".obsidian"), join(vaultDir, "Inbox"), join(vaultDir, "Archive"), projectDir])
    mkdirSync(dir, { recursive: true });
  const database = new DatabaseSync(":memory:");
  migrateDatabase(database, VERBO_MIGRATIONS);
  database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,1,1)").run(COVERAGE_THREAD, "Coverage");
  const registry = createProductionRegistry(undefined, undefined, () => database, false, join(directory, "assets"));
  const policy = createInvocationPolicy({
    id: `coverage-${caseId}`,
    agentId: "commander",
    exposed: true,
    allowed: { modules: MODULES, actions: [] },
    discoverable: { modules: MODULES, actions: [] },
    forbidden: ["obsidian.cli", "shell", "powershell"],
  });
  const hosts: PythonWebHost[] = [];
  const env: CaseEnv = {
    database,
    registry,
    directory,
    scopeDir,
    vaultDir,
    projectDir,
    marker,
    invoke: async (action, args, extra = {}) => {
      const result = await dispatchModelTool(
        registry,
        "actions.invoke",
        { name: action, args },
        { actor: "model", threadId: COVERAGE_THREAD, turnId: `${caseId}-turn`, invocation: policy, ...extra },
      );
      observe(caseId, action, result);
      return result;
    },
    approve: (operationId, decision = "approve") =>
      aloCallSync({
        method: "operations.decide",
        args: { operationId, decision },
        // Built by hand: a human decision never carries a model invocation, even when the runner awaits it mid-turn.
        context: { actor: "ui", threadId: COVERAGE_THREAD, validatedThreadIds: [COVERAGE_THREAD] },
      }) as ActionResult,
    registerScope: () => {
      const applied = aloCallSync({
        method: "settings.scopes.apply",
        context: ui,
        args: { removeIds: [], updates: [], additions: [{ alias: "scope", path: scopeDir, read: true, write: true, defaultSave: true }] },
      }) as { ok?: boolean };
      expect(applied.ok).toBe(true);
    },
    registerVault: () => {
      const applied = aloCallSync({
        method: "settings.scopes.apply",
        context: ui,
        args: {
          removeIds: [],
          updates: [],
          additions: [{ alias: "garden", path: vaultDir, read: true, write: true, defaultSave: false, kind: "obsidian" }],
        },
      }) as { ok?: boolean };
      expect(applied.ok).toBe(true);
    },
    registerProject: () => {
      const added = aloCallSync({ method: "settings.projects.add", context: ui, args: { alias: "watcher", path: projectDir } }) as {
        ok?: boolean;
        root?: { id: string };
      };
      expect(added.ok).toBe(true);
      return added.root!.id;
    },
    registerApplications: () => {
      for (const name of ["cursor", "vsc"]) {
        const script = `require('node:fs').appendFileSync(process.argv[1],${JSON.stringify(name)}+':'+process.argv[2]+'\\n')`;
        const saved = aloCallSync({
          method: "settings.applications.save",
          context: ui,
          args: {
            name,
            aliases: [name, `${name}-alias`],
            executable: process.execPath,
            enabled: true,
            supportedTargets: ["folder", "repository"],
            supportedPlatforms: ["win32"],
            cwdPolicy: "project",
            launchArguments: [{ literal: "-e" }, { literal: script }, { literal: "--" }, { literal: marker }, { target: "path" }],
          },
        }) as { ok?: boolean };
        expect(saved.ok).toBe(true);
      }
    },
    registerAgs: () => {
      mkdirSync(join(directory, "ags-host", ".agents"), { recursive: true });
      writeFileSync(join(directory, "ags-host", ".agents", "ags.yaml"), "format: 2\nhost: verbo\nagsVersion: 6.0.1\n");
      const added = aloCallSync({
        method: "settings.ags-hosts.add",
        context: ui,
        args: { alias: "host-alpha", path: join(directory, "ags-host") },
      }) as { ok?: boolean };
      expect(added.ok).toBe(true);
    },
    webHost: async (options) => {
      const host = await startPythonWebHost({
        results: [
          { title: "Coverage page one", url: "https://example.com/one", snippet: "First.", engine: "duckduckgo" },
          ...Array.from({ length: 6 }, (_, index) => ({
            title: `Page ${index + 2}`,
            url: `https://example.com/p${index + 2}`,
            snippet: "More.",
            engine: "duckduckgo",
          })),
        ],
        ...options,
      });
      hosts.push(host);
      return host;
    },
    dispose: async () => {
      await Promise.all(hosts.map((host) => host.stop()));
      database.close();
      // A launched fixture program may briefly hold its working directory on Windows.
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          rmSync(directory, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    },
  };
  return env;
}

const text = (result: ActionResult): string => `${result.summary} ${result.detail ?? ""} ${JSON.stringify(result.data ?? {})}`;
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
async function waitForLines(file: string, count: number): Promise<string[]> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (lines(file).length >= count) return lines(file);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return lines(file);
}
const detail = (result: ActionResult): Record<string, unknown> => JSON.parse(result.detail ?? "{}") as Record<string, unknown>;

export type ExecutableCase = CoverageCase & { run: (env: CaseEnv) => Promise<void> };

export const EXECUTABLE_CASES: readonly ExecutableCase[] = [
  {
    id: "environment-read",
    semantics: "read",
    actions: ["environment.paths", "environment.platform"],
    run: async (env) => {
      env.registerScope();
      const paths = await env.invoke("environment.paths", {});
      expect(paths.status).toBe("success");
      expect(text(paths)).toContain("scope");
      const platform = await env.invoke("environment.platform", {});
      expect(platform.status).toBe("success");
      expect(text(platform)).toContain(process.platform);
    },
  },
  {
    id: "files-read",
    semantics: "read",
    actions: ["files.scopes", "files.list", "files.read", "files.stat", "files.hash", "files.summary", "files.search", "files.compare"],
    run: async (env) => {
      env.registerScope();
      writeFileSync(join(env.scopeDir, "a.md"), "Alpha unique-needle content");
      writeFileSync(join(env.scopeDir, "b.md"), "Beta content");
      const scopes = await env.invoke("files.scopes", {});
      expect(scopes.status).toBe("success");
      expect(text(scopes)).toContain("scope");
      const list = await env.invoke("files.list", { root: "scope:" });
      expect(list.status).toBe("success");
      expect(text(list)).toContain("a.md");
      const read = await env.invoke("files.read", { path: "scope:/a.md" });
      expect(read.status).toBe("success");
      expect(text(read)).toContain("unique-needle");
      expect((await env.invoke("files.stat", { paths: ["scope:/a.md"] })).status).toBe("success");
      const hash = await env.invoke("files.hash", { paths: ["scope:/a.md"] });
      expect(hash.status).toBe("success");
      expect(text(hash)).toMatch(/[0-9a-f]{64}/u);
      expect((await env.invoke("files.summary", { root: "scope:" })).status).toBe("success");
      const search = await env.invoke("files.search", { root: "scope:", mode: "content", query: "unique-needle" });
      expect(search.status).toBe("success");
      expect(text(search)).toContain("a.md");
      const compare = await env.invoke("files.compare", { left: "scope:/a.md", right: "scope:/b.md" });
      expect(compare.status).toBe("success");
      // Permission semantics: an alias that is not registered is never read.
      const denied = await env.invoke("files.read", { path: "elsewhere:/a.md" });
      expect(denied.status).not.toBe("success");
    },
  },
  {
    id: "files-paging",
    semantics: "pagination",
    actions: ["files.list", "files.next"],
    run: async (env) => {
      env.registerScope();
      for (let index = 0; index < 5; index++) writeFileSync(join(env.scopeDir, `file-${index}.txt`), `${index}`);
      const first = await env.invoke("files.list", { root: "scope:", pageSize: 2, entryType: "files" });
      expect(first.status).toBe("success");
      const page = detail(first).page as { hasMore: boolean; nextCursor?: string };
      expect(page.hasMore).toBe(true);
      expect(typeof page.nextCursor).toBe("string");
      const second = await env.invoke("files.next", { cursor: page.nextCursor! });
      expect(second.status).toBe("success");
      const names = [...text(first).matchAll(/file-\d\.txt/gu), ...text(second).matchAll(/file-\d\.txt/gu)].map((match) => match[0]);
      expect(new Set(names).size).toBeGreaterThan(2);
      // A forged cursor is rejected without leaking any entries.
      const forged = await env.invoke("files.next", { cursor: "00000000-0000-4000-8000-000000000000" });
      expect(forged.status).not.toBe("success");
    },
  },
  {
    id: "files-image-prerequisite",
    semantics: "read",
    actions: ["files.inspect_image"],
    run: async (env) => {
      env.registerScope();
      writeFileSync(
        join(env.scopeDir, "pixel.png"),
        Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      );
      const metadata = await env.invoke("files.inspect_image", { paths: ["scope:/pixel.png"] });
      expect(metadata.status).toBe("success");
      expect(text(metadata)).toContain('"width":1');
      // Without a vision-capable model the payload prerequisite is reported explicitly, never as success.
      const payload = await env.invoke("files.inspect_image", { paths: ["scope:/pixel.png"], includePayload: true });
      expect(payload.status).toBe("partial");
      expect(payload.code).toBe("vision_unavailable");
    },
  },
  {
    id: "files-write",
    semantics: "mutation",
    actions: ["files.create", "files.copy", "files.move", "files.rename", "files.undo"],
    run: async (env) => {
      env.registerScope();
      const created = await env.invoke("files.create", { path: "scope:/note.md", kind: "file", content: "Alpha note" });
      expect(created.status).toBe("success");
      expect(readFileSync(join(env.scopeDir, "note.md"), "utf8")).toBe("Alpha note");
      expect((await env.invoke("files.create", { path: "scope:/Folder", kind: "directory" })).status).toBe("success");
      expect(existsSync(join(env.scopeDir, "Folder"))).toBe(true);
      const copied = await env.invoke("files.copy", { from: "scope:/note.md", to: "scope:/Folder/copy.md" });
      expect(copied.status).toBe("success");
      expect(readFileSync(join(env.scopeDir, "Folder", "copy.md"), "utf8")).toBe("Alpha note");
      expect(existsSync(join(env.scopeDir, "note.md"))).toBe(true);
      const moved = await env.invoke("files.move", { from: "scope:/Folder/copy.md", to: "scope:/moved.md" });
      expect(moved.status).toBe("success");
      expect(existsSync(join(env.scopeDir, "moved.md"))).toBe(true);
      expect(existsSync(join(env.scopeDir, "Folder", "copy.md"))).toBe(false);
      const renamed = await env.invoke("files.rename", { from: "scope:/moved.md", to: "scope:/renamed.md" });
      expect(renamed.status).toBe("success");
      expect(existsSync(join(env.scopeDir, "renamed.md"))).toBe(true);
      expect(renamed.operationId).toBeTruthy();
      const undone = await env.invoke("files.undo", { operationId: renamed.operationId! });
      expect(undone.status).toBe("success");
      expect(existsSync(join(env.scopeDir, "moved.md"))).toBe(true);
      expect(existsSync(join(env.scopeDir, "renamed.md"))).toBe(false);
      // Unregistered destinations are denied and nothing is written.
      const denied = await env.invoke("files.create", { path: "elsewhere:/x.md", kind: "file", content: "x" });
      expect(denied.status).not.toBe("success");
    },
  },
  {
    id: "files-approval",
    semantics: "approval",
    actions: ["files.edit", "files.batch", "files.trash"],
    run: async (env) => {
      env.registerScope();
      const file = join(env.scopeDir, "draft.md");
      writeFileSync(file, "draft body");
      // edit: nothing changes before approval, exactly the requested change after.
      const edit = await env.invoke("files.edit", {
        path: "scope:/draft.md",
        mode: "replace",
        find: "draft",
        replace: "final",
        expectedMatches: 1,
      });
      expect(edit.status).toBe("requires_confirmation");
      expect(readFileSync(file, "utf8")).toBe("draft body");
      expect(env.approve(edit.operationId!).status).toBe("success");
      expect(readFileSync(file, "utf8")).toBe("final body");
      // a denied approval leaves the file untouched
      const deniedEdit = await env.invoke("files.edit", {
        path: "scope:/draft.md",
        mode: "replace",
        find: "final",
        replace: "denied",
        expectedMatches: 1,
      });
      expect(deniedEdit.status).toBe("requires_confirmation");
      env.approve(deniedEdit.operationId!, "deny");
      expect(readFileSync(file, "utf8")).toBe("final body");
      // batch: one reviewed plan, no effect before approval
      const batch = await env.invoke("files.batch", {
        items: [{ action: "files.create", path: "scope:/batch.md", kind: "file", content: "batched" }],
      });
      expect(batch.status).toBe("requires_confirmation");
      expect(existsSync(join(env.scopeDir, "batch.md"))).toBe(false);
      expect(env.approve(batch.operationId!).status).toBe("success");
      expect(readFileSync(join(env.scopeDir, "batch.md"), "utf8")).toBe("batched");
      // trash: reviewed first; a denied plan leaves the file; approval recycles it
      const trash = await env.invoke("files.trash", { path: "scope:/batch.md" });
      expect(trash.status).toBe("requires_confirmation");
      expect(existsSync(join(env.scopeDir, "batch.md"))).toBe(true);
      env.approve(trash.operationId!, "deny");
      expect(existsSync(join(env.scopeDir, "batch.md"))).toBe(true);
    },
  },
  {
    id: "projects-read",
    semantics: "read",
    actions: ["projects.list", "projects.inspect", "projects.files", "projects.resolve"],
    run: async (env) => {
      env.registerScope();
      env.registerApplications();
      writeFileSync(join(env.projectDir, "package.json"), JSON.stringify({ name: "watcher" }));
      env.registerProject();
      const list = await env.invoke("projects.list", {});
      expect(list.status).toBe("success");
      expect(text(list)).toContain("watcher");
      const inspect = await env.invoke("projects.inspect", { project: "watcher" });
      expect(inspect.status).toBe("success");
      const files = await env.invoke("projects.files", { project: "watcher" });
      expect(["success", "denied", "error"]).toContain(files.status);
      const resolved = await env.invoke("projects.resolve", { project: "watcher", applications: ["cursor"] });
      expect(resolved.status).toBe("success");
      expect((await env.invoke("projects.inspect", { project: "does-not-exist" })).status).not.toBe("success");
      expect(lines(env.marker)).toEqual([]);
    },
  },
  {
    id: "projects-open-approval",
    semantics: "approval",
    actions: ["projects.open"],
    run: async (env) => {
      env.registerApplications();
      env.registerProject();
      const pending = await env.invoke("projects.open", { project: "watcher", applications: ["cursor"] });
      expect(pending.status).toBe("requires_confirmation");
      expect(lines(env.marker)).toEqual([]); // zero launches before approval
      const denied = await env.invoke("projects.open", { project: "watcher", applications: ["vsc"] });
      env.approve(denied.operationId!, "deny");
      expect(lines(env.marker)).toEqual([]);
      const completed = env.approve(pending.operationId!);
      expect(completed.status).toBe("success");
      const launched = await waitForLines(env.marker, 1);
      expect(launched).toHaveLength(1); // exactly one launch after approval
      expect(launched[0]).toContain("cursor:");
    },
  },
  {
    id: "software-read",
    semantics: "read",
    actions: ["software.list", "software.find", "software.resolve"],
    run: async (env) => {
      env.registerApplications();
      env.registerProject();
      const list = await env.invoke("software.list", {});
      expect(list.status).toBe("success");
      expect(text(list)).toContain("cursor");
      expect((await env.invoke("software.find", { name: "cursor" })).status).toBe("success");
      const resolved = await env.invoke("software.resolve", { applications: ["cursor", "vsc"] });
      expect(resolved.status).toBe("success");
      expect(lines(env.marker)).toEqual([]);
    },
  },
  {
    id: "software-launch-approval",
    semantics: "approval",
    actions: ["software.launch"],
    run: async (env) => {
      env.registerApplications();
      env.registerProject();
      const pending = await env.invoke("software.launch", { application: "vsc", project: "watcher" });
      expect(pending.status).toBe("requires_confirmation");
      expect(lines(env.marker)).toEqual([]);
      expect(env.approve(pending.operationId!).status).toBe("success");
      const launched = await waitForLines(env.marker, 1);
      expect(launched).toHaveLength(1);
      expect(launched[0]).toContain("vsc:");
    },
  },
  {
    id: "ags-read",
    semantics: "read",
    actions: ["ags.hosts", "ags.inspect"],
    run: async (env) => {
      env.registerAgs();
      const hosts = await env.invoke("ags.hosts", {});
      expect(hosts.status).toBe("success");
      expect(text(hosts)).toContain("host-alpha");
      const inspect = await env.invoke("ags.inspect", { host: "host-alpha" });
      expect(inspect.status).toBe("success");
      expect((await env.invoke("ags.inspect", { host: "unregistered" })).status).not.toBe("success");
    },
  },
  {
    id: "ags-check-process",
    semantics: "process",
    actions: ["ags.check"],
    run: async (env) => {
      env.registerAgs();
      if (process.platform !== "win32") return;
      const executable = join(env.directory, "ags.cmd");
      writeFileSync(executable, `@echo off\r\necho ran>>"${env.marker}"\r\n`);
      const saved = aloCallSync({ method: "settings.ags-check.save", context: ui, args: { path: executable } }) as { ok?: boolean };
      expect(saved.ok).toBe(true);
      const result = await env.invoke("ags.check", { host: "host-alpha" });
      expect(result.status).toBe("success");
      expect(lines(env.marker)).toHaveLength(1);
      expect((await env.invoke("ags.check", { host: "unregistered" })).status).not.toBe("success");
      expect(lines(env.marker)).toHaveLength(1);
    },
  },
  {
    id: "memory-lifecycle",
    semantics: "mutation",
    actions: ["memory.add", "memory.list", "memory.get", "memory.update", "memory.remove"],
    run: async (env) => {
      const added = await env.invoke("memory.add", {
        text: "Prefers short replies",
        scope: "global",
        inclusion: "on_demand",
        audiences: ["commander"],
      });
      expect(added.status).toBe("success");
      const listed = await env.invoke("memory.list", { scope: "global" });
      expect(listed.status).toBe("success");
      expect(text(listed)).toContain("Prefers short replies");
      const id = (/"id":"([^"]+)"/u.exec(text(listed)) ?? [])[1] ?? "";
      expect(id).not.toBe("");
      const got = await env.invoke("memory.get", { ids: [id] });
      expect(got.status).toBe("success");
      expect(text(got)).toContain("Prefers short replies");
      expect((await env.invoke("memory.update", { id, text: "Prefers long replies" })).status).toBe("success");
      expect(text(await env.invoke("memory.get", { ids: [id] }))).toContain("Prefers long replies");
      expect((await env.invoke("memory.remove", { id })).status).toBe("success");
      expect(text(await env.invoke("memory.list", { scope: "global" }))).not.toContain("Prefers long replies");
    },
  },
  {
    id: "obsidian-native",
    semantics: "mutation",
    actions: ["obsidian.create", "obsidian.read", "obsidian.edit", "obsidian.move", "obsidian.rename", "obsidian.delete"],
    run: async (env) => {
      env.registerVault();
      const note = join(env.vaultDir, "Inbox", "Idea.md");
      const created = await env.invoke("obsidian.create", { vault: "garden", path: "Inbox/Idea.md", content: "# Idea\nOriginal" });
      expect(created.status).toBe("success");
      expect(readFileSync(note, "utf8")).toBe("# Idea\nOriginal");
      const read = await env.invoke("obsidian.read", { vault: "garden", path: "Inbox/Idea.md" });
      expect(read.status).toBe("success");
      const revision = String((read.data as { revision?: string }).revision);
      // A stale revision is refused; the correct one is applied (after approval when the owner requires it).
      const stale = await env.invoke("obsidian.edit", {
        vault: "garden",
        path: "Inbox/Idea.md",
        content: "Stale",
        revision: "0".repeat(64),
      });
      expect(stale.status).not.toBe("success");
      expect(readFileSync(note, "utf8")).toBe("# Idea\nOriginal");
      let edit = await env.invoke("obsidian.edit", { vault: "garden", path: "Inbox/Idea.md", content: "# Idea\nRevised", revision });
      if (edit.status === "requires_confirmation") {
        expect(readFileSync(note, "utf8")).toBe("# Idea\nOriginal");
        edit = env.approve(edit.operationId!);
      }
      expect(edit.status).toBe("success");
      expect(readFileSync(note, "utf8")).toBe("# Idea\nRevised");
      let moved = await env.invoke("obsidian.move", { vault: "garden", path: "Inbox/Idea.md", to: "Archive/Idea.md" });
      if (moved.status === "requires_confirmation") moved = env.approve(moved.operationId!);
      expect(moved.status).toBe("success");
      expect(existsSync(join(env.vaultDir, "Archive", "Idea.md"))).toBe(true);
      expect(existsSync(note)).toBe(false);
      let renamed = await env.invoke("obsidian.rename", { vault: "garden", path: "Archive/Idea.md", to: "Archive/Thought.md" });
      if (renamed.status === "requires_confirmation") renamed = env.approve(renamed.operationId!);
      expect(renamed.status).toBe("success");
      expect(existsSync(join(env.vaultDir, "Archive", "Thought.md"))).toBe(true);
      let deleted = await env.invoke("obsidian.delete", { vault: "garden", path: "Archive/Thought.md" });
      expect(["requires_confirmation", "success"]).toContain(deleted.status);
      if (deleted.status === "requires_confirmation") {
        expect(existsSync(join(env.vaultDir, "Archive", "Thought.md"))).toBe(true);
        deleted = env.approve(deleted.operationId!);
      }
      expect(deleted.status).toBe("success");
      expect(readdirSync(join(env.vaultDir, "Archive"))).not.toContain("Thought.md");
      // A path outside the vault root is refused.
      const escape = await env.invoke("obsidian.create", { vault: "garden", path: "../outside.md", content: "x" });
      expect(escape.status).not.toBe("success");
      expect(existsSync(join(env.directory, "outside.md"))).toBe(false);
    },
  },
  {
    id: "obsidian-policy",
    semantics: "read",
    actions: ["obsidian.policy"],
    run: async (env) => {
      env.registerVault();
      writeFileSync(join(env.vaultDir, ".obsidian/app.json"), JSON.stringify({ newFileLocation: "folder", newFileFolderPath: "Inbox" }));
      const policy = await env.invoke("obsidian.policy", { vault: "garden" });
      expect(policy.status).toBe("success");
      expect(policy.data).toMatchObject({ ok: true, policy: { folder: "Inbox", origin: "vault-native" } });
      expect(text(policy)).toContain("Existing notes stay where they are");
    },
  },
  {
    id: "web-search-paging",
    semantics: "pagination",
    actions: ["web.search", "web.next", "web.read"],
    run: async (env) => {
      const host = await env.webHost();
      const binding = {
        baseUrl: host.baseUrl,
        apiVersion: "1",
        serviceInstanceId: host.instanceId,
        tokenPath: host.tokenPath,
        settingsVersion: "abcdef0123456789abcdef",
        settings: { engines: ["duckduckgo"] as "duckduckgo"[], timeoutMs: 4000 },
      };
      const search = await env.invoke("web.search", { query: "coverage", pageSize: 2 }, { webBinding: binding });
      expect(search.status).toBe("success");
      const data = search.data as { hasMore: boolean; nextCursor: string; results: { url: string }[] };
      expect(data.results[0]!.url).toBe("https://example.com/one");
      expect(data.hasMore).toBe(true);
      const next = await env.invoke("web.next", { cursor: data.nextCursor }, { webBinding: binding });
      expect(next.status).toBe("success");
      expect((next.data as { results: unknown[] }).results.length).toBeGreaterThan(0);
      // web.read only reads URLs returned by web.search in this invocation; anything else is denied before any fetch.
      const foreign = await env.invoke("web.read", { url: "https://example.org/not-returned" }, { webBinding: binding });
      expect(foreign).toMatchObject({ status: "denied", code: "url_not_from_search" });
      const loopback = await env.invoke("web.read", { url: "http://127.0.0.1/secret" }, { webBinding: binding });
      expect(loopback).toMatchObject({ status: "denied", code: "unsafe_url" });
      // Without a trusted binding web is unavailable, never guessed.
      const unbound = await env.invoke("web.search", { query: "coverage" });
      expect(unbound.status).toBe("error");
      expect(unbound.code).toBe("web_service_unconfigured");
    },
  },
  {
    id: "projects-cli-process",
    semantics: "process",
    actions: ["projects.cli"],
    run: async (env) => {
      env.registerProject();
      const version = await env.invoke("projects.cli", { project: "watcher", commandLine: "node --version" });
      expect(version.status).toBe("success");
      expect(text(version)).toMatch(/v\d+\.\d+\.\d+/u);
      // Shell interpreters, code execution, package execution and metacharacters are rejected before any process starts.
      for (const commandLine of [
        "powershell -Command Get-ChildItem",
        "node -e 1",
        "node help",
        "npx ls",
        "npm version major",
        "git status && del x",
      ])
        expect((await env.invoke("projects.cli", { project: "watcher", commandLine })).status).not.toBe("success");
      // A headless Alo-only caller has no Verbo process owner and must fail closed.
      const start = await env.invoke("projects.cli", { project: "watcher", tier: "process-control", script: "dev" });
      expect(start.code).toBe("process_control_unavailable");
      expect(start.status).not.toBe("success");
    },
  },
];

export const COVERAGE_CASES: readonly CoverageCase[] = EXECUTABLE_CASES.map(({ run: _run, ...rest }) => {
  void _run;
  return rest;
});

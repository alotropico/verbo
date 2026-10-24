import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileScopeRecord } from "../../shared/files";
import type { RegisteredRoot } from "../../shared/projects";
import type { ScopeStore } from "../db/scopes";
import { effectiveProjectScope, setProjectWriteAccess } from "./project-access";
import { resolveFileReference } from "./path-policy";

const root = "C:\\Cosmos\\projects";
const project: RegisteredRoot = {
  id: "aa2a970e-7088-4b05-916b-8b4d80a59e47",
  alias: "verbo",
  path: `${root}\\verbo`,
  createdAt: 1,
};
const parent: FileScopeRecord = {
  id: "parent",
  alias: "projects",
  aliases: ["projects"],
  path: root,
  read: true,
  write: true,
  defaultSave: false,
  kind: "projects",
  createdAt: 1,
  updatedAt: 1,
};

describe("project file access", () => {
  it("uses the nearest scope and creates a project-level override", () => {
    const apply = vi.fn(() => ({ ok: true as const, summary: "Saved", scopes: [] }));
    const store = { list: () => [parent], apply } as unknown as ScopeStore;
    expect(effectiveProjectScope(project.path, store.list())?.write).toBe(true);
    expect(setProjectWriteAccess(project, store, false).ok).toBe(true);
    expect(apply).toHaveBeenCalledWith({
      removeIds: [],
      updates: [],
      additions: [
        expect.objectContaining({
          alias: "project-verbo",
          path: project.path,
          read: true,
          write: false,
        }),
      ],
    });
    const child = { ...parent, id: "child", alias: "project-verbo", aliases: ["project-verbo"], path: project.path, write: false };
    expect(effectiveProjectScope(project.path, [parent, child])?.write).toBe(false);
  });

  it("updates an exact scope without creating a duplicate", () => {
    const exact = { ...parent, id: "exact", path: project.path, write: false };
    const apply = vi.fn(() => ({ ok: true as const, summary: "Saved", scopes: [] }));
    const store = { list: () => [parent, exact], apply } as unknown as ScopeStore;
    setProjectWriteAccess(project, store, true);
    expect(apply).toHaveBeenCalledWith({
      removeIds: [],
      additions: [],
      updates: [expect.objectContaining({ id: exact.id, write: true })],
    });
  });

  it("denies a parent alias write through a read-only project scope", () => {
    const directory = mkdtempSync(join(tmpdir(), "verbo-project-access-"));
    const projectPath = join(directory, "verbo");
    mkdirSync(projectPath);
    writeFileSync(join(projectPath, "existing.txt"), "original");
    try {
      const scopes = [
        { ...parent, path: directory },
        { ...parent, id: "project", alias: "project-verbo", aliases: ["project-verbo"], path: projectPath, write: false },
      ];
      expect(
        resolveFileReference({
          reference: "projects:/verbo/existing.txt",
          purpose: "write",
          actor: "model",
          scopes,
          grants: [],
        }),
      ).toMatchObject({ ok: false, code: "write_denied" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

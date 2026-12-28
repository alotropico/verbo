import type { RegisteredRoot } from "../../shared/projects";
import { displayFinalPath, type FileScopeRecord } from "../../shared/files";
import type { ScopeStore } from "../db/scopes";
import { isFinalPathInside } from "./windows-containment";

function samePath(left: string, right: string): boolean {
  return isFinalPathInside(left, right) && isFinalPathInside(right, left);
}

export function effectiveProjectScope(path: string, scopes: readonly FileScopeRecord[]): FileScopeRecord | undefined {
  return scopes
    .filter((scope) => isFinalPathInside(scope.path, path))
    .sort((left, right) => displayFinalPath(right.path).length - displayFinalPath(left.path).length)[0];
}

export function setProjectWriteAccess(project: RegisteredRoot, store: ScopeStore, write: boolean): ReturnType<ScopeStore["apply"]> {
  const scopes = store.list();
  const exact = scopes.find((scope) => samePath(scope.path, project.path));
  if (exact) {
    if (exact.read && exact.write === write && (write || !exact.defaultSave)) {
      return { ok: true, scopes, summary: "Project access is already configured." };
    }
    return store.apply({
      removeIds: [],
      additions: [],
      updates: [
        {
          id: exact.id,
          alias: exact.aliases.join(", "),
          read: true,
          write,
          defaultSave: write && exact.defaultSave,
          kind: exact.kind,
          routingDescription: exact.routingDescription,
        },
      ],
    });
  }

  const used = new Set(scopes.flatMap((scope) => scope.aliases));
  const base = `project-${project.alias}`.slice(0, 32);
  let alias = base;
  let suffix = 2;
  while (used.has(alias)) {
    const ending = `-${suffix++}`;
    alias = `${base.slice(0, 32 - ending.length)}${ending}`;
  }
  return store.apply({
    removeIds: [],
    updates: [],
    additions: [
      {
        alias,
        path: project.path,
        read: true,
        write,
        defaultSave: false,
        kind: "none",
        routingDescription: `File access for project ${project.alias}.`,
      },
    ],
  });
}

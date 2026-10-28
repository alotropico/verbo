import { createHash } from "node:crypto";
import type { FileScopeRecord } from "../../../shared/files";
import { effectiveProjectScope } from "../../files/project-access";

export type ProjectCandidate = {
  id: string;
  alias: string;
  aliases: string[];
  kind: "project" | "vault" | "folder";
  effectiveRead: boolean;
  effectiveWrite: boolean;
  registered: boolean;
  /** The request names this candidate by id, alias or associated path. */
  relevant?: true;
  scopeId?: string;
  scopeAlias?: string;
  defaultSave?: boolean;
  associatedPaths?: string[];
  description?: string;
};

export type ProjectRoutingProjection = {
  candidates: ProjectCandidate[];
  /** Deterministic digest of registration + scope content; same counts with edited content differ. */
  sourceVersion: string;
  totalAvailable: number;
  omittedCount: number;
  generation: number;
  /** True only when every registration is listed. Incomplete discovery must be disclosed, never presented as a full inventory. */
  complete: boolean;
  /** Aliases that name more than one candidate; they cannot select a target. */
  ambiguousAliases: string[];
  estimatedTokens: number;
};

export type ProjectInput = { id: string; alias: string; path: string };

export const MAX_PROJECT_CANDIDATES = 30;
export const MAX_PROJECT_TOKENS = 1024;

function tokensOf(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

function mentions(text: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(text);
}

/** Digest of everything routing depends on: registration ids/aliases/paths, scope ids/aliases/paths/permissions/kind. */
export function projectSourceVersion(input: {
  scopes: readonly FileScopeRecord[];
  projects: readonly ProjectInput[];
  generation?: number;
}): string {
  const scopes = [...input.scopes]
    .map((scope) => ({
      id: scope.id,
      alias: scope.alias,
      aliases: [...scope.aliases].sort(),
      path: scope.path,
      read: scope.read,
      write: scope.write,
      defaultSave: scope.defaultSave,
      kind: scope.kind ?? "none",
      description: scope.routingDescription ?? "",
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const projects = [...input.projects]
    .map((project) => ({ id: project.id, alias: project.alias, path: project.path }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return createHash("sha256")
    .update(JSON.stringify({ generation: input.generation ?? 0, scopes, projects }))
    .digest("hex")
    .slice(0, 24);
}

function compact(candidate: ProjectCandidate): ProjectCandidate {
  const { associatedPaths: _paths, description: _description, ...rest } = candidate;
  void _paths;
  void _description;
  return { ...rest, aliases: rest.aliases.slice(0, 4) };
}

export function buildProjectProjection(input: {
  scopes: readonly FileScopeRecord[];
  projects: readonly ProjectInput[];
  generation?: number;
  request?: string;
  maxCandidates?: number;
  maxTokens?: number;
}): ProjectRoutingProjection {
  const maxCandidates = input.maxCandidates ?? MAX_PROJECT_CANDIDATES;
  const maxTokens = input.maxTokens ?? MAX_PROJECT_TOKENS;
  const generation = input.generation ?? 0;
  const query = input.request?.trim();

  const rawCandidates: ProjectCandidate[] = [];
  const coveredScopeIds = new Set<string>();

  // 1. Registered projects: registration never grants access; permissions come from the innermost enclosing scope.
  for (const project of input.projects) {
    const scope = effectiveProjectScope(project.path, input.scopes);
    if (scope) coveredScopeIds.add(scope.id);
    const aliases = [project.alias, ...(scope ? scope.aliases.filter((alias) => alias.toLowerCase() !== project.alias.toLowerCase()) : [])];
    rawCandidates.push({
      id: project.id,
      alias: project.alias,
      aliases,
      kind: "project",
      effectiveRead: scope ? scope.read : false,
      effectiveWrite: scope ? scope.write : false,
      registered: true,
      ...(scope ? { scopeId: scope.id, scopeAlias: scope.alias } : {}),
      associatedPaths: [project.path],
    });
  }

  // 2. Scopes that are not already a registered project's access (standalone folders, vaults).
  for (const scope of input.scopes) {
    if (coveredScopeIds.has(scope.id)) continue;
    rawCandidates.push({
      id: scope.id,
      alias: scope.alias,
      aliases: scope.aliases,
      kind: scope.kind === "obsidian" ? "vault" : "folder",
      effectiveRead: scope.read,
      effectiveWrite: scope.write,
      registered: false,
      scopeId: scope.id,
      ...(scope.defaultSave ? { defaultSave: true } : {}),
      ...(scope.routingDescription ? { description: scope.routingDescription.slice(0, 200) } : {}),
    });
  }

  for (const candidate of rawCandidates) {
    if (
      query &&
      [candidate.id, candidate.alias, ...candidate.aliases, ...(candidate.associatedPaths ?? [])].some((token) => mentions(query, token))
    )
      candidate.relevant = true;
  }

  const aliasOwners = new Map<string, Set<string>>();
  for (const candidate of rawCandidates)
    for (const alias of [candidate.alias, ...candidate.aliases]) {
      const key = alias.toLowerCase();
      aliasOwners.set(key, (aliasOwners.get(key) ?? new Set()).add(candidate.id));
    }
  const ambiguousAliases = [...aliasOwners]
    .filter(([, owners]) => owners.size > 1)
    .map(([alias]) => alias)
    .sort();

  const sorted = [...rawCandidates].sort((left, right) => {
    if (left.relevant && !right.relevant) return -1;
    if (!left.relevant && right.relevant) return 1;
    if (left.registered && !right.registered) return -1;
    if (!left.registered && right.registered) return 1;
    return left.alias.localeCompare(right.alias) || left.id.localeCompare(right.id);
  });

  const totalAvailable = rawCandidates.length;
  const sourceVersion = projectSourceVersion({ scopes: input.scopes, projects: input.projects, generation });
  const assemble = (candidates: ProjectCandidate[]): ProjectRoutingProjection => {
    const projection: ProjectRoutingProjection = {
      candidates,
      sourceVersion,
      totalAvailable,
      omittedCount: totalAvailable - candidates.length,
      generation,
      complete: candidates.length === totalAvailable,
      ambiguousAliases,
      estimatedTokens: 0,
    };
    projection.estimatedTokens = tokensOf(projection);
    return projection;
  };

  // Budget includes the metadata envelope and the very first candidate: an oversized entry is compacted, then omitted.
  let kept: ProjectCandidate[] = [];
  for (const candidate of sorted) {
    if (kept.length >= maxCandidates) break;
    const fits = (entry: ProjectCandidate): boolean => assemble([...kept, entry]).estimatedTokens <= maxTokens;
    if (fits(candidate)) kept = [...kept, candidate];
    else if (fits(compact(candidate))) kept = [...kept, compact(candidate)];
  }
  return assemble(kept);
}

export type ProjectSnapshot =
  | { status: "ok"; scopes: FileScopeRecord[]; projects: ProjectInput[]; generation: number; sourceVersion: string }
  | { status: "stale"; code: "stale_state"; attempts: number };

export type OwnerRead = {
  scopes: FileScopeRecord[];
  projects: ProjectInput[];
  generation: number;
  /** The owner produced scopes, generation and registrations inside one read transaction. */
  atomic?: boolean;
};

/**
 * Request-scoped owner snapshot. An atomic owner read is consistent by construction; any other reader is
 * read twice and must agree on content (not only a generation counter or record count). Disagreement
 * retries at most twice and then returns typed stale state instead of a mixed view.
 */
export async function acquireProjectSnapshot(read: () => OwnerRead | Promise<OwnerRead>, maxRetries = 2): Promise<ProjectSnapshot> {
  const versionOf = (value: OwnerRead): string =>
    projectSourceVersion({ scopes: value.scopes, projects: value.projects, generation: value.generation });
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const first = await read();
    if (first.atomic)
      return {
        status: "ok",
        scopes: first.scopes,
        projects: first.projects,
        generation: first.generation,
        sourceVersion: versionOf(first),
      };
    const second = await read();
    const version = versionOf(second);
    if (versionOf(first) === version)
      return { status: "ok", scopes: second.scopes, projects: second.projects, generation: second.generation, sourceVersion: version };
  }
  return { status: "stale", code: "stale_state", attempts: maxRetries + 1 };
}

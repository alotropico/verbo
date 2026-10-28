import { describe, expect, it } from "vitest";
import type { FileScopeRecord } from "../../../shared/files";
import {
  acquireProjectSnapshot,
  buildProjectProjection,
  MAX_PROJECT_CANDIDATES,
  MAX_PROJECT_TOKENS,
  projectSourceVersion,
  type OwnerRead,
  type ProjectInput,
} from "./project-projector";

const createScope = (overrides: Partial<FileScopeRecord>): FileScopeRecord => ({
  id: "scope-1",
  alias: "work",
  aliases: ["work"],
  path: "C:/projects/work",
  read: true,
  write: true,
  defaultSave: false,
  kind: "projects",
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe("project-projector", () => {
  it("handles empty registrations cleanly", () => {
    const projection = buildProjectProjection({ scopes: [], projects: [], generation: 1 });
    expect(projection.candidates).toHaveLength(0);
    expect(projection.totalAvailable).toBe(0);
    expect(projection.omittedCount).toBe(0);
    expect(projection.complete).toBe(true);
    expect(projection.sourceVersion).toMatch(/^[0-9a-f]{24}$/u);
  });

  it("distinguishes registration from effective read/write permission (registration alone never grants access)", () => {
    const projection = buildProjectProjection({
      scopes: [],
      projects: [{ id: "proj-unscoped", alias: "Unscoped", path: "C:/projects/unscoped" }],
    });
    const candidate = projection.candidates[0]!;
    expect(candidate).toMatchObject({ id: "proj-unscoped", registered: true, effectiveRead: false, effectiveWrite: false });
    expect(candidate.scopeId).toBeUndefined();
  });

  it("enforces nested scope denial (innermost enclosing scope overrides outer scope)", () => {
    const outerPath = "C:\\Cosmos\\projects";
    const innerPath = "C:\\Cosmos\\projects\\alotropico\\verbo";
    const scopes = [
      createScope({ id: "outer", alias: "outer", aliases: ["outer"], path: outerPath, read: true, write: true }),
      createScope({ id: "inner-deny", alias: "inner-deny", aliases: ["inner-deny"], path: innerPath, read: true, write: false }),
    ];
    const projects = [
      { id: "proj-safe", alias: "Safe", path: outerPath },
      { id: "proj-nested", alias: "Nested", path: innerPath },
    ];
    const projection = buildProjectProjection({ scopes, projects });
    expect(projection.candidates.find((c) => c.id === "proj-safe")).toMatchObject({
      effectiveRead: true,
      effectiveWrite: true,
      scopeId: "outer",
    });
    expect(projection.candidates.find((c) => c.id === "proj-nested")).toMatchObject({
      effectiveRead: true,
      effectiveWrite: false,
      scopeId: "inner-deny",
    });
  });

  it("denies read on a registered project whose nearest scope denies read", () => {
    const projection = buildProjectProjection({
      scopes: [
        createScope({ id: "outer", alias: "outer", aliases: ["outer"], path: "C:/p", read: true, write: true }),
        createScope({ id: "deny", alias: "deny", aliases: ["deny"], path: "C:/p/secret", read: false, write: false }),
      ],
      projects: [{ id: "secret-project", alias: "Secret", path: "C:/p/secret" }],
    });
    expect(projection.candidates.find((c) => c.id === "secret-project")).toMatchObject({ effectiveRead: false, effectiveWrite: false });
  });

  it("bounds multipage inventories to <= 30 candidates and <= 1024 tokens including metadata, disclosing omissions", () => {
    const projects = Array.from({ length: 50 }, (_, i) => ({ id: `proj-${i}`, alias: `Project_${i}`, path: `C:/projects/dir_${i}` }));
    const scopes = projects.map((p, i) => createScope({ id: `scope-${i}`, alias: p.alias, aliases: [p.alias], path: p.path }));
    const projection = buildProjectProjection({ scopes, projects, generation: 3 });
    expect(projection.candidates.length).toBeLessThanOrEqual(MAX_PROJECT_CANDIDATES);
    expect(projection.totalAvailable).toBe(50);
    expect(projection.omittedCount).toBe(50 - projection.candidates.length);
    expect(projection.omittedCount).toBeGreaterThan(0);
    expect(projection.complete).toBe(false);
    // The whole projection object (envelope and every candidate) is within the allowance.
    expect(Math.ceil(JSON.stringify(projection).length / 4)).toBeLessThanOrEqual(MAX_PROJECT_TOKENS);
    expect(projection.estimatedTokens).toBeLessThanOrEqual(MAX_PROJECT_TOKENS);
    const again = buildProjectProjection({ scopes, projects, generation: 3 });
    expect(again).toEqual(projection);
  });

  it("does not force an oversized first candidate through the token allowance", () => {
    const huge = "x".repeat(6000);
    const projects = [
      { id: "huge", alias: "Huge", path: `C:/projects/${huge}` },
      { id: "small", alias: "Small", path: "C:/projects/small" },
    ];
    const projection = buildProjectProjection({ scopes: [], projects, request: "tell me about Huge" });
    expect(projection.estimatedTokens).toBeLessThanOrEqual(MAX_PROJECT_TOKENS);
    const huge1 = projection.candidates.find((candidate) => candidate.id === "huge");
    // Relevant but oversized: compacted (path dropped) rather than exceeding the allowance, and still listed or omitted explicitly.
    if (huge1) expect(huge1.associatedPaths).toBeUndefined();
    else expect(projection.omittedCount).toBeGreaterThan(0);
    expect(projection.candidates.some((candidate) => candidate.id === "small")).toBe(true);
    // A single entry that cannot fit even compacted is omitted and incompleteness is disclosed.
    const tiny = buildProjectProjection({ scopes: [], projects: [{ id: "a", alias: "A", path: "C:/a" }], maxTokens: 40 });
    expect(tiny.candidates).toHaveLength(0);
    expect(tiny.omittedCount).toBe(1);
    expect(tiny.complete).toBe(false);
  });

  it("flags relevant candidates, sorts them first and reports ambiguous aliases", () => {
    const projects = [
      { id: "p-alpha", alias: "AlphaCore", path: "C:/projects/alpha" },
      { id: "p-beta", alias: "BetaSystem", path: "C:/projects/beta" },
      { id: "p-gamma", alias: "GammaTool", path: "C:/projects/gamma" },
    ];
    const scopes = projects.map((p) => createScope({ id: p.id, alias: p.alias, aliases: [p.alias], path: p.path }));
    const projection = buildProjectProjection({ scopes, projects, request: "Please check the status of GammaTool" });
    expect(projection.candidates[0]).toMatchObject({ id: "p-gamma", relevant: true });
    expect(projection.candidates.filter((candidate) => candidate.relevant)).toHaveLength(1);
    const ambiguous = buildProjectProjection({
      scopes: [],
      projects: [
        { id: "one", alias: "Atlas", path: "C:/one" },
        { id: "two", alias: "atlas", path: "C:/two" },
      ],
    });
    expect(ambiguous.ambiguousAliases).toEqual(["atlas"]);
  });

  it("changes the source version when content changes but counts stay the same", () => {
    const scopes = [createScope({ id: "s1", alias: "one", aliases: ["one"], path: "C:/one" })];
    const projects: ProjectInput[] = [{ id: "p1", alias: "One", path: "C:/one" }];
    const base = projectSourceVersion({ scopes, projects, generation: 1 });
    expect(projectSourceVersion({ scopes, projects, generation: 1 })).toBe(base);
    expect(projectSourceVersion({ scopes, projects: [{ ...projects[0]!, alias: "Renamed" }], generation: 1 })).not.toBe(base);
    expect(projectSourceVersion({ scopes, projects: [{ ...projects[0]!, path: "C:/elsewhere" }], generation: 1 })).not.toBe(base);
    expect(projectSourceVersion({ scopes: [{ ...scopes[0]!, aliases: ["uno"] }], projects, generation: 1 })).not.toBe(base);
    expect(projectSourceVersion({ scopes: [{ ...scopes[0]!, write: false }], projects, generation: 1 })).not.toBe(base);
    expect(projectSourceVersion({ scopes: [{ ...scopes[0]!, read: false }], projects, generation: 1 })).not.toBe(base);
    expect(projectSourceVersion({ scopes, projects, generation: 2 })).not.toBe(base);
  });

  it("trusts an atomic owner read with one call", async () => {
    let calls = 0;
    const snapshot = await acquireProjectSnapshot(() => {
      calls += 1;
      return { scopes: [createScope({ id: "s1" })], projects: [{ id: "p1", alias: "P1", path: "C:/p1" }], generation: 2, atomic: true };
    });
    expect(snapshot.status).toBe("ok");
    expect(calls).toBe(1);
  });

  it("acquires a consistent snapshot from a non-atomic owner, retrying when content changes mid-read", async () => {
    let calls = 0;
    const read = (): OwnerRead => {
      calls += 1;
      // The first attempt sees a permission edit between its two reads, with an unchanged generation and counts.
      return {
        scopes: [createScope({ id: "s1", write: calls !== 2 })],
        projects: [{ id: "p1", alias: "P1", path: "C:/p1" }],
        generation: 5,
      };
    };
    const snapshot = await acquireProjectSnapshot(read, 2);
    expect(snapshot.status).toBe("ok");
    expect(calls).toBe(4);
    if (snapshot.status === "ok") expect(snapshot.scopes[0]!.write).toBe(true);
  });

  it("returns typed stale state when owner content keeps changing beyond two retries", async () => {
    let version = 0;
    const read = (): OwnerRead => ({ scopes: [createScope({ id: "s", alias: `a${++version}` })], projects: [], generation: 1 });
    expect(await acquireProjectSnapshot(read, 2)).toEqual({ status: "stale", code: "stale_state", attempts: 3 });
    expect(version).toBe(6);
  });
});

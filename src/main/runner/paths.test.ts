import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { visualRunnerPaths } from "./paths";

vi.mock("../alo/global-runtime.mjs", () => ({
  globalAlo: () => ({ node: process.execPath, entry: join(tmpdir(), "global-alo/dist/cli/main.js") }),
}));

function fixture(): { workspace: string; root: string; env: Record<string, string>; packaged: boolean } {
  const workspace = mkdtempSync(join(tmpdir(), "verbo-runner-paths-"));
  const root = join(workspace, ".tmp/world");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "runner-world.json"),
    JSON.stringify({ version: 1, kind: "verbo-visible-runner", sessionId: randomUUID(), root }),
  );
  const env = {
    VERBO_VISIBLE_RUNNER_ROOT: root,
    VERBO_ALO_NODE: process.execPath,
    VERBO_ALO_ENTRY: join(tmpdir(), "global-alo/dist/cli/main.js"),
    VERBO_ALO_PROFILE: join(root, "alo-profile/alo.sqlite"),
  };
  return { workspace, root, env, packaged: false };
}
describe("separate visible launch world", () => {
  it("is unavailable by default and rejects packaged/mixed/compatibility launches", () => {
    const f = fixture();
    expect(visualRunnerPaths({ ...f, env: {} })).toBeUndefined();
    expect(() => visualRunnerPaths({ ...f, packaged: true })).toThrow();
    expect(() => visualRunnerPaths({ ...f, env: { ...f.env, VERBO_HIDDEN_TEST_ROOT: f.root } })).toThrow();
    expect(() => visualRunnerPaths({ ...f, env: { ...f.env, VERBO_WORKFLOW_V1: "0" } })).toThrow();
  });
  it("separates all writable roots and rejects personal profiles/executable overrides", () => {
    const f = fixture();
    const paths = visualRunnerPaths(f)!;
    expect(paths.userData).toBe(join(f.root, "user-data"));
    expect(paths.aloProfile).toBe(f.env.VERBO_ALO_PROFILE);
    expect(() => visualRunnerPaths({ ...f, env: { ...f.env, VERBO_ALO_PROFILE: join(f.workspace, "personal.sqlite") } })).toThrow();
    expect(() => visualRunnerPaths({ ...f, env: { ...f.env, VERBO_ALO_ENTRY: join(f.workspace, "arbitrary.js") } })).toThrow();
    expect(() => visualRunnerPaths({ ...f, env: { ...f.env, VERBO_VISIBLE_RUNNER_ROOT: f.workspace } })).toThrow();
  });
  it("rejects junctions pointing at an outside tree before profile creation", () => {
    const f = fixture();
    const outside = join(f.workspace, "personal");
    mkdirSync(outside);
    symlinkSync(outside, join(f.root, "user-data"), process.platform === "win32" ? "junction" : "dir");
    expect(() => visualRunnerPaths(f)).toThrow(/junction/u);
  });
});

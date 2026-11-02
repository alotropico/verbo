import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { hiddenTestPaths, type HiddenTestPaths } from "../hidden-test";

export type VisualRunnerPaths = HiddenTestPaths & { sessionId: string; fixtures: string; evidence: string };

/** Reject junctions/symlinks in every existing part of an owned writable path. */
export function assertRunnerPath(root: string, path: string): void {
  const suffix = relative(root, path);
  if (suffix.startsWith("..") || isAbsolute(suffix)) throw new Error("Runner path escapes its owned world.");
  let current = root;
  for (const part of ["", ...suffix.split(/[\\/]/u).filter(Boolean)]) {
    current = part ? join(current, part) : current;
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) throw new Error("Runner paths cannot use symbolic links or junctions.");
  }
}

export function visualRunnerPaths(input: { env: NodeJS.ProcessEnv; packaged: boolean; workspace: string }): VisualRunnerPaths | undefined {
  const requested = input.env.VERBO_VISIBLE_RUNNER_ROOT;
  if (!requested) return;
  if (input.packaged || !isAbsolute(requested) || input.env.VERBO_HIDDEN_TEST_ROOT || input.env.VERBO_WORKFLOW_V1 === "0")
    throw new Error("The visible runner requires a separate absolute development world and the normal workflow path.");
  const temporary = resolve(input.workspace, ".tmp");
  const root = resolve(requested);
  assertRunnerPath(temporary, root);
  const canonical = realpathSync(root);
  const suffix = relative(realpathSync(temporary), canonical);
  if (!suffix || suffix.startsWith("..") || isAbsolute(suffix))
    throw new Error("Runner world must be inside the workspace .tmp directory.");
  const paths = hiddenTestPaths({ ...input.env, VERBO_HIDDEN_TEST_ROOT: root }, false)!;
  for (const [key, expected] of [
    ["VERBO_ALO_NODE", join(input.workspace, "resources/alo/node.exe")],
    ["VERBO_ALO_ENTRY", join(input.workspace, "resources/alo/app/node_modules/alo/dist/cli/main.js")],
  ] as const) {
    if (resolve(input.env[key]!).toLowerCase() !== resolve(expected).toLowerCase())
      throw new Error("The runner requires the prepared Alo runtime.");
    assertRunnerPath(resolve(input.workspace, "resources"), expected);
  }
  const owned = { ...paths, fixtures: join(root, "fixtures"), evidence: join(root, "evidence") };
  for (const path of [owned.userData, owned.sessionData, owned.aloProfile, owned.fixtures, owned.evidence, join(root, "runner-world.json")])
    assertRunnerPath(root, path);
  const marker = z
    .object({ version: z.literal(1), kind: z.literal("verbo-visible-runner"), sessionId: z.string().uuid(), root: z.string() })
    .strict()
    .parse(JSON.parse(readFileSync(join(root, "runner-world.json"), "utf8")));
  if (resolve(marker.root).toLowerCase() !== root.toLowerCase()) throw new Error("Runner ownership marker does not match this world.");
  return { ...owned, sessionId: marker.sessionId };
}

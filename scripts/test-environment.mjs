import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function createTestTemp() {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, "verbo-tests-"));
  return {
    directory,
    dispose() {
      if (dirname(directory) !== parent || !directory.startsWith(join(parent, "verbo-tests-")))
        throw new Error("Unexpected test temp path.");
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** The selected integration controls require real atomic renames and Windows junctions. */
export function assertNativeFixtures(root) {
  const probe = mkdtempSync(join(root, "native-fixture-"));
  try {
    const target = join(probe, "target");
    mkdirSync(target);
    writeFileSync(join(target, "before"), "fixture");
    renameSync(join(target, "before"), join(target, "after"));
    symlinkSync(target, join(probe, "linked"), "junction");
  } catch (error) {
    throw new Error(
      `Native fixture preflight failed (${error.code ?? "unknown"}). Run these integration checks on a Windows host that permits atomic renames and junctions.`,
      { cause: error },
    );
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

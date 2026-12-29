/** Every backend test gets isolated command storage; tests never select the real user profile. */
import { afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalAlo } from "../alo/global-runtime.mjs";
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "verbo-alo-test-"));
  const runtime = globalAlo();
  vi.stubEnv("VERBO_ALO_NODE", runtime.node);
  vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
  vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "alo.sqlite"));
  vi.stubEnv("ALO_USAGE_DIR", join(directory, "usage"));
});
afterEach(async () => {
  const { stopAloBridge } = await vi.importActual<typeof import("../alo/client")>("../alo/client");
  await stopAloBridge();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

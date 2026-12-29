/** Fixture-only owner access. Production Verbo never opens the Alo database. */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { globalAlo } from "../alo/global-runtime.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, vi } from "vitest";
import type { ActionContext } from "../capabilities/registry";
import type { ActionResult } from "../../shared/action-contract";
import type { CommandResource } from "../../shared/command-receipts";
const require = createRequire(import.meta.url);
type Input = {
  result: ActionResult;
  context: ActionContext;
  startedAt: number;
  resources: CommandResource[];
};
const owner = require(
  join(dirname(globalAlo().entry), "../profile/stores/command-receipts.js"),
) as {
  persistCommandReceipt(database: DatabaseSync, input: Input): ActionResult;
};
const profile = require(join(dirname(globalAlo().entry), "../profile/database.js")) as {
  openProfile(path: string): DatabaseSync;
};
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "verbo-owner-fixture-"));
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
export function persistCommandReceipt(
  _database: DatabaseSync,
  input: Input,
): ActionResult {
  const database = profile.openProfile(process.env.VERBO_ALO_PROFILE!);
  try {
    return owner.persistCommandReceipt(database, input);
  } finally {
    database.close();
  }
}
export function fixtureReceiptIds(): { id: string }[] {
  const database = profile.openProfile(process.env.VERBO_ALO_PROFILE!);
  try {
    return database
      .prepare("SELECT id FROM command_receipts ORDER BY id")
      .all()
      .map((row) => ({ id: String(row.id) }));
  } finally {
    database.close();
  }
}

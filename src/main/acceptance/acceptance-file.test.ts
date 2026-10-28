import { it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateAcceptanceFile, type AcceptanceFile } from "./gates";

/**
 * Final release gate: `VERBO_ACCEPTANCE_FILE=.tmp/records/<run>/acceptance.json npx vitest run
 * src/main/acceptance/acceptance-file.test.ts` fails for missing evidence, failed commands, incomplete or
 * out-of-order checkpoints and unresolved items. Skipped when no file is named.
 */
it.skipIf(!process.env.VERBO_ACCEPTANCE_FILE)(
  "the recorded acceptance run is complete, linked to existing evidence and fully passed",
  () => {
    const file = resolve(process.env.VERBO_ACCEPTANCE_FILE!);
    const acceptance = JSON.parse(readFileSync(file, "utf8")) as AcceptanceFile;
    const problems = validateAcceptanceFile(acceptance, (path) => existsSync(resolve(path)));
    if (problems.length) throw new Error(`Acceptance is not complete:\n- ${problems.join("\n- ")}`);
  },
);

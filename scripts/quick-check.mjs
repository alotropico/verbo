// No inference, environment repair, owner rebuild or profile reuse. Run from any working directory.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { verifyAloBundle } from "./alo-bundle.mjs";
import { evidenceStatus, scorecardMarkdown, sourceIdentity, summarizeVitest } from "./quick-check-results.mjs";
import { assertNativeFixtures, createTestTemp } from "./test-environment.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const owner = resolve(root, "../alo");
const output = join(root, ".tmp/records", `${new Date().toISOString().slice(0, 10)}-quick-check-${Date.now()}-${randomUUID().slice(0, 8)}`);
mkdirSync(output, { recursive: true });
let temp;
const report = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  scope: "quick deterministic verification",
  releaseAcceptance: "not-run",
  identity: sourceIdentity(root, owner),
  runtime: { node: process.execPath, ownerEntry: join(owner, "dist/cli/main.js") },
  status: "blocked",
  checks: [],
};
const tests = [
  "scripts/quick-check-results.test.mjs",
  "src/main/alo/client.test.ts",
  "src/main/alo/data.test.ts",
  "src/main/alo/bridge.test.ts",
  "src/main/alo/runtime.test.ts",
  "src/main/files/folder-import.test.ts",
  "src/main/acceptance/state-scenarios.test.ts",
  "src/main/acceptance/gates.test.ts",
  "src/renderer/src/runtime/autosave.test.ts",
  "src/renderer/src/runtime/settings-session.test.ts",
  "src/renderer/src/components/project-table-model.test.ts",
  "src/renderer/src/components/ProjectsTable.test.ts",
];

try {
  if (Number(process.versions.node.split(".")[0]) < 24 || process.versions.electron || process.platform !== "win32")
    throw new Error("Requires standalone Node >=24 on Windows.");
  if (!existsSync(join(owner, "dist/cli/main.js")))
    throw new Error("Missing sibling Alo owner entry; build it explicitly before running checks.");
  if (["VERBO_ALO_NODE", "VERBO_ALO_ENTRY", "VERBO_ALO_PROFILE"].some((key) => process.env[key]))
    throw new Error("Clear Alo runtime/profile overrides before verification; fixtures select isolated profiles.");
  verifyAloBundle({ bundle: join(root, "resources/alo"), owner });
  temp = createTestTemp();
  assertNativeFixtures(temp.directory);
  report.checks.push({
    name: "preflight",
    status: "pass",
    reason:
      "Standalone runtime, native filesystem fixtures, owner entry and prepared bundle/dist agreement verified; source hashes retained separately.",
  });
  const json = join(output, "vitest.json");
  const args = [
    join(root, "node_modules/vitest/vitest.mjs"),
    "run",
    ...tests,
    "--reporter=default",
    "--reporter=json",
    `--outputFile=${json}`,
  ];
  const command = `node node_modules/vitest/vitest.mjs run ${tests.join(" ")} --reporter=default --reporter=json --outputFile=${json}`;
  const env = { ...process.env, TEMP: temp.directory, TMP: temp.directory };
  // Every opt-in test in this selection must remain opt-out even if the invoking shell enables live gates.
  delete env.VERBO_LIVE_ALO;
  delete env.VERBO_LIVE_OLLAMA;
  const log = [];
  const exitCode = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, args, { cwd: root, env, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => {
      log.push(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      log.push(chunk);
      process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      log.push(Buffer.from(`Runner spawn failed: ${error.code ?? "unknown"}\n`));
    });
    child.on("close", resolveExit);
  });
  writeFileSync(join(output, "runner.log"), Buffer.concat(log));
  let result;
  try {
    result = JSON.parse(readFileSync(json, "utf8"));
  } catch {
    /* Missing output is blocked, never a pass. */
  }
  const check = {
    name: "integration and state regressions",
    ...summarizeVitest(result, exitCode, tests),
    exitCode,
    command,
    evidence: json,
    identity: report.identity,
  };
  check.observedStatus = check.status;
  check.status = evidenceStatus(check, sourceIdentity(root, owner));
  report.checks.push(check);
  report.status = check.status;
} catch (error) {
  report.checks.push({ name: "preflight", status: "blocked", reason: error.message });
  report.checks.push({ name: "integration and state regressions", status: "not-run" });
} finally {
  try {
    temp?.dispose();
  } catch (error) {
    report.checks.push({ name: "temp cleanup", status: "fail", reason: error.message });
    report.status = "fail";
  }
}
report.finishedAt = new Date().toISOString();
writeFileSync(join(output, "scorecard.json"), JSON.stringify(report, null, 2) + "\n");
writeFileSync(join(output, "scorecard.md"), scorecardMarkdown(report));
console.log(`Quick verification: ${report.status}. Scorecard: ${join(output, "scorecard.md")}`);
process.exitCode = report.status === "pass" ? 0 : 1;

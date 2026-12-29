import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { globalAlo } from "../src/main/alo/global-runtime.mjs";
import { spawnSync } from "node:child_process";

export function digestFiles(root, paths) {
  const hash = createHash("sha256");
  function visit(relative) {
    const path = join(root, relative);
    if (!existsSync(path)) {
      hash.update(`${relative}:missing\0`);
      return;
    }
    const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile())
        hash
          .update(name)
          .update("\0")
          .update(readFileSync(join(root, name)));
      else throw new Error(`Unexpected source entry: ${name}`);
    }
  }
  for (const relative of paths) {
    if (!existsSync(join(root, relative))) hash.update(`${relative}:missing\0`);
    else if (relative.includes("."))
      hash
        .update(relative)
        .update("\0")
        .update(readFileSync(join(root, relative)));
    else visit(relative);
  }
  return hash.digest("hex");
}

export function sourceIdentity(root) {
  let alo;
  try {
    const { entry, node } = globalAlo();
    const owner = resolve(entry, "../../..");
    alo = { entry, node, dist: digestFiles(owner, ["package.json", "dist"]) };
  } catch {
    alo = { entry: "unavailable", node: "unavailable", dist: "unavailable" };
  }
  function commit(cwd) {
    const child = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", windowsHide: true, shell: false, timeout: 5000 });
    return child.status === 0 ? child.stdout.trim() : "unavailable";
  }
  return {
    verbo: {
      commit: commit(root),
      source: digestFiles(root, [
        "src",
        "scripts",
        "package.json",
        "pnpm-lock.yaml",
        "vitest.config.ts",
        "tsconfig.node.json",
        "tsconfig.web.json",
      ]),
    },
    alo,
    node: process.versions.node,
  };
}

export function summarizeVitest(report, exitCode, requiredFiles = []) {
  if (!report) return { status: "blocked", reason: "Vitest produced no readable JSON report" };
  const counts = { passed: report.numPassedTests ?? 0, failed: report.numFailedTests ?? 0, skipped: report.numPendingTests ?? 0 };
  const failures = [];
  const assertions = (report.testResults ?? []).flatMap((suite) => suite.assertionResults ?? []);
  if (assertions.filter((test) => test.status === "passed").length !== counts.passed)
    failures.push({ kind: "test-loading", message: "Missing or inconsistent assertion evidence" });
  for (const file of requiredFiles) {
    const suite = (report.testResults ?? []).find((suite) => suite.name?.replace(/\\/gu, "/").endsWith(`/${file}`));
    if (!suite?.assertionResults?.some((test) => test.status === "passed"))
      failures.push({ kind: "test-loading", message: `Required suite did not run: ${file}` });
  }
  for (const suite of report.testResults ?? []) {
    if (suite.status === "failed" && !suite.assertionResults?.some((test) => test.status === "failed"))
      failures.push({ suite: suite.name, kind: "test-loading", message: suite.message });
    for (const test of suite.assertionResults ?? []) {
      if (test.status !== "failed") continue;
      const message = (test.failureMessages ?? []).join("\n");
      failures.push({
        suite: suite.name,
        test: test.fullName,
        kind: /timed out|ETIMEDOUT/u.test(message)
          ? "timeout"
          : /AloBridgeError|Alo process failed/u.test(message)
            ? "owner-process"
            : "assertion",
        message,
      });
    }
  }
  return {
    status:
      exitCode === 0 && report.success === true && counts.passed > 0 && counts.failed === 0 && failures.length === 0 ? "pass" : "fail",
    counts,
    failures,
  };
}

export function evidenceStatus(record, identity, exists = existsSync) {
  if (!record.evidence || !exists(record.evidence)) return "not-run";
  // Committing identical bytes does not invalidate a check; hashes include dirty/untracked sources.
  const content = (value) => JSON.stringify(value, (key, field) => (key === "commit" ? undefined : field));
  if (content(record.identity) !== content(identity)) return "stale";
  return record.status;
}

export function scorecardMarkdown(report) {
  return [
    "# Quick verification scorecard",
    "",
    `Status: **${report.status}**. Scope: deterministic integration/state checks only; full release acceptance: **not-run**.`,
    "",
    `Verbo: ${report.identity.verbo.commit} / source ${report.identity.verbo.source}`,
    `Global Alo: ${report.identity.alo.entry} / dist ${report.identity.alo.dist}`,
    `Node: ${report.identity.alo.node} / test runner ${report.identity.node}`,
    "",
    "| Check | Status | Counts / reason | Command | Evidence |",
    "| --- | --- | --- | --- | --- |",
    ...report.checks.map(
      (check) =>
        `| ${check.name} | ${check.status} | ${check.counts ? `${check.counts.passed} passed, ${check.counts.failed} failed, ${check.counts.skipped} skipped` : (check.reason ?? "").replace(/[|\r\n]/gu, " ")} | ${check.command ?? "—"} | ${check.evidence ?? "—"} |`,
    ),
    "",
    "Historical records are not a current pass. Re-evaluate their source identity and evidence paths before reuse.",
    "",
  ].join("\n");
}

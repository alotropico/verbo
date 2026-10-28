import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { STATE_SCENARIOS } from "./state-scenarios";

const REQUIRED_ROWS = 12;

describe("state scenario evidence links", () => {
  it("covers every required row and links only to tests that exist", () => {
    expect(STATE_SCENARIOS).toHaveLength(REQUIRED_ROWS);
    expect(new Set(STATE_SCENARIOS.map((scenario) => scenario.id)).size).toBe(REQUIRED_ROWS);
    const problems: string[] = [];
    for (const scenario of STATE_SCENARIOS) {
      if (!scenario.tests.length) problems.push(`${scenario.id}: no linked test`);
      for (const { file, title } of scenario.tests) {
        const path = resolve(file);
        if (!existsSync(path)) {
          problems.push(`${scenario.id}: missing file ${file}`);
          continue;
        }
        if (!readFileSync(path, "utf8").includes(title)) problems.push(`${scenario.id}: no test titled "${title}" in ${file}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

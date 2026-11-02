import { expect, it } from "vitest";
import { evidenceStatus, summarizeVitest } from "./quick-check-results.mjs";

it("fails for actual failed assertions, load errors, missing output and nonzero exits", () => {
  const passed = {
    success: true,
    numPassedTests: 1,
    testResults: [{ name: "/repo/control.test.ts", assertionResults: [{ status: "passed" }] }],
  };
  expect(summarizeVitest(passed, 0).status).toBe("pass");
  expect(summarizeVitest(passed, 0, ["control.test.ts"]).status).toBe("pass");
  expect(summarizeVitest(passed, 1).status).toBe("fail");
  expect(summarizeVitest(undefined, 0).status).toBe("blocked");
  expect(summarizeVitest({ success: true, numPassedTests: 0 }, 0).status).toBe("fail");
  expect(summarizeVitest({ ...passed, testResults: [] }, 0).status).toBe("fail");
  expect(summarizeVitest(passed, 0, ["missing.test.ts"]).status).toBe("fail");
  expect(
    summarizeVitest(
      { ...passed, testResults: [...passed.testResults, { name: "/repo/skipped.test.ts", assertionResults: [{ status: "skipped" }] }] },
      0,
      ["skipped.test.ts"],
    ).status,
  ).toBe("fail");
  const assertion = {
    ...passed,
    success: false,
    numPassedTests: 0,
    numFailedTests: 1,
    testResults: [{ assertionResults: [{ status: "failed", failureMessages: ["AloBridgeError: ETIMEDOUT"] }] }],
  };
  expect(summarizeVitest(assertion, 1)).toMatchObject({ status: "fail", failures: [{ kind: "timeout" }] });
  expect(
    summarizeVitest(
      {
        ...passed,
        numPassedTests: 0,
        success: false,
        testResults: [{ status: "failed", message: "ENOENT ssr cache", assertionResults: [] }],
      },
      1,
    ),
  ).toMatchObject({ status: "fail", failures: [{ kind: "test-loading" }] });
});

it("keeps missing evidence and changed source identities distinct from a current pass", () => {
  const identity = { source: "current" };
  const record = { status: "pass", evidence: "result.json", identity };
  expect(evidenceStatus(record, identity, () => true)).toBe("pass");
  expect(evidenceStatus(record, { source: "changed" }, () => true)).toBe("stale");
  expect(evidenceStatus(record, identity, () => false)).toBe("not-run");
  expect(evidenceStatus({ ...record, identity: { ...identity, commit: "before" } }, { ...identity, commit: "after" }, () => true)).toBe(
    "pass",
  );
});

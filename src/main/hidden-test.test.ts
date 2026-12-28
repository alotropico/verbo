import { resolve, join } from "node:path";
import { describe, expect, it } from "vitest";
import { hiddenTestPaths, trialTimeout } from "./hidden-test";

const root = resolve(".tmp/scratch/isolated-hidden-fixture");
const env = {
  VERBO_HIDDEN_TEST_ROOT: root,
  VERBO_ALO_NODE: resolve("resources/alo/node.exe"),
  VERBO_ALO_ENTRY: resolve("resources/alo/app/node_modules/alo/dist/cli/main.js"),
  VERBO_ALO_PROFILE: join(root, "alo-profile", "alo.sqlite"),
};

describe("isolated hidden development launch", () => {
  it("extends only explicitly opted-in hidden trials", () => {
    expect(trialTimeout(100, 500, {})).toBe(100);
    expect(trialTimeout(100, 500, { VERBO_CORRECTNESS_TRIAL: "1" })).toBe(100);
    expect(trialTimeout(100, 500, env)).toBe(100);
    expect(trialTimeout(100, 500, { ...env, VERBO_CORRECTNESS_TRIAL: "1" })).toBe(500);
  });

  it("does not enable itself in ordinary application launches", () => {
    expect(hiddenTestPaths({}, false)).toBeUndefined();
    expect(hiddenTestPaths({}, true)).toBeUndefined();
  });

  it("binds all writable profiles to the explicitly supplied campaign", () => {
    expect(hiddenTestPaths(env, false)).toEqual({
      root,
      userData: join(root, "user-data"),
      sessionData: join(root, "session-data"),
      aloProfile: env.VERBO_ALO_PROFILE,
    });
  });

  it("rejects packaged, relative and partially configured launches before startup", () => {
    expect(() => hiddenTestPaths(env, true)).toThrow("development campaign root");
    expect(() => hiddenTestPaths({ ...env, VERBO_HIDDEN_TEST_ROOT: "relative" }, false)).toThrow("absolute");
    for (const key of ["VERBO_ALO_NODE", "VERBO_ALO_ENTRY", "VERBO_ALO_PROFILE"])
      expect(() => hiddenTestPaths({ ...env, [key]: undefined }, false)).toThrow("all three isolated");
    expect(() => hiddenTestPaths({ ...env, VERBO_ALO_ENTRY: "relative.js" }, false)).toThrow("all three isolated");
    expect(() => hiddenTestPaths({ ...env, VERBO_ALO_PROFILE: resolve("personal.sqlite") }, false)).toThrow("all three isolated");
  });
});

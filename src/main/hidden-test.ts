import { isAbsolute, join, resolve } from "node:path";

/** Long-running correctness trials opt in explicitly. No effect in regular sessions. */
export function trialTimeout(normalMs: number, generousMs: number, env = process.env): number {
  return env.VERBO_HIDDEN_TEST_ROOT && env.VERBO_CORRECTNESS_TRIAL === "1" ? generousMs : normalMs;
}

export type HiddenTestPaths = {
  root: string;
  userData: string;
  sessionData: string;
  aloProfile: string;
};

/** Opt-in development presentation only; command admission and IPC remain unchanged. */
export function hiddenTestPaths(env: NodeJS.ProcessEnv, packaged: boolean): HiddenTestPaths | undefined {
  const requested = env.VERBO_HIDDEN_TEST_ROOT;
  if (!requested) return undefined;
  if (packaged || !isAbsolute(requested)) throw new Error("Hidden acceptance requires an absolute development campaign root.");
  const root = resolve(requested);
  const paths = {
    root,
    userData: join(root, "user-data"),
    sessionData: join(root, "session-data"),
    aloProfile: join(root, "alo-profile", "alo.sqlite"),
  };
  if (
    !env.VERBO_ALO_NODE ||
    !isAbsolute(env.VERBO_ALO_NODE) ||
    !env.VERBO_ALO_ENTRY ||
    !isAbsolute(env.VERBO_ALO_ENTRY) ||
    !env.VERBO_ALO_PROFILE ||
    !isAbsolute(env.VERBO_ALO_PROFILE) ||
    resolve(env.VERBO_ALO_PROFILE) !== paths.aloProfile
  )
    throw new Error("Hidden acceptance requires all three isolated Alo runtime overrides.");
  return paths;
}

import { FALLBACK_MODEL } from "../../shared/models";
import { trialTimeout } from "../hidden-test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// Same subscription-only boundary as Alo's job-opportunities scheduler.
// Verbo owns all tools. The CLI receives a single prompt on stdin.
export const GROK_MODEL = FALLBACK_MODEL.id;
export const GROK_ARGS = [
  "-p", "--model", GROK_MODEL, "--effort", FALLBACK_MODEL.effort, "--output-format", "json",
  "--no-memory", "--no-subagents", "--no-plan", "--disable-web-search",
  "--permission-mode", "dontAsk", "--tools", "", "--max-turns", "1", "--verbatim",
];

export function subscriptionEnv(home: string, cwd: string, env = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/api[_-]?key|token|secret|password|CODEX_HOME|^GROK_|^XAI_|^VERBO_|^ALO_|^ELECTRON_|^NODE_OPTIONS$|^(HOME|USERPROFILE)$/i.test(key))
      continue;
    clean[key] = value;
  }
  return { ...clean, GROK_HOME: join(home, ".grok"), HOME: cwd, USERPROFILE: cwd };
}

export type RunGrok = (args: string[], stdin?: string) => Promise<unknown>;

export async function checkSubscription(run: RunGrok): Promise<void> {
  const auth = z.object({ isAuthenticated: z.literal(true), hasAccessToken: z.literal(true), hasRefreshToken: z.literal(true) });
  if (!auth.safeParse(await run(["whoami", "--format", "json"])).success) throw Error("grok_sign_in_required");
  const empty = z.array(z.unknown()).length(0);
  const isolation = z.object({
    mcpServers: empty, hooks: empty, plugins: empty, projectInstructions: empty,
    skills: z.array(z.object({ source: z.object({ type: z.literal("bundled") }) })),
  });
  if (!isolation.safeParse(await run(["inspect", "--json"])).success) throw Error("grok_isolation_failed");
  const usage = z.object({
    status: z.literal("ok"), plan: z.string().min(1), partialFailure: z.literal(false).nullish(),
    usedPercent: z.number().nonnegative().lt(75),
    payAsYouGo: z.object({ mode: z.string().optional(), limitCents: z.number().nullable().optional() })
      .refine((pay) => pay.mode === "disabled" || pay.limitCents === 0),
  });
  if (!usage.safeParse(await run(["usage", "--json"])).success) throw Error("grok_usage_guard");
}

const envelope = z.object({
  type: z.literal("result"), subtype: z.literal("success").optional(), is_error: z.literal(false).optional(),
  error: z.null().optional(), stopReason: z.literal("end_turn").optional(),
  model: z.literal(GROK_MODEL).optional(), modelUsage: z.record(z.string(), z.unknown()).optional(),
  reasoning_effort: z.literal(FALLBACK_MODEL.effort).optional(), num_turns: z.literal(1).optional(),
  tool_calls: z.array(z.unknown()).length(0).nullish(), result: z.string().trim().min(1),
  usage: z.object({
    total_tokens: z.number().int().nonnegative().optional(),
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
  }).optional(),
});

export function parseGrokEnvelope(raw: unknown) {
  const result = envelope.safeParse(raw);
  if (!result.success) throw Error("grok_invalid_envelope");
  const { model, modelUsage, usage, result: text } = result.data;
  const models = Object.keys(modelUsage ?? {});
  if ((!model && !models.length) || models.some((id) => id !== GROK_MODEL)) throw Error("grok_unexpected_model");
  const metric = z.number().int().nonnegative().optional();
  const byModel = z.object({ inputTokens: metric, outputTokens: metric, totalTokens: metric }).safeParse(modelUsage?.[GROK_MODEL]).data;
  const generated = usage?.output_tokens ?? byModel?.outputTokens;
  const total = usage?.total_tokens ?? byModel?.totalTokens;
  const prompt = total !== undefined && generated !== undefined && total >= generated
    ? total - generated : usage?.input_tokens ?? byModel?.inputTokens;
  return { text, prompt, generated, ...(total !== undefined ? { total } : {}) };
}

export async function callGrok(prompt: string, signal: AbortSignal, allowed: () => boolean) {
  signal.throwIfAborted();
  const home = homedir();
  const file = join(home, ".grok", "bin", process.platform === "win32" ? "grok.exe" : "grok");
  const cwd = await mkdtemp(join(tmpdir(), "verbo-grok-"));
  try {
    const env = subscriptionEnv(home, cwd);
    const run: RunGrok = (args, stdin = "") => new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const child = execFile(file, args, {
        cwd, env, shell: false, windowsHide: true, signal, encoding: "utf8", maxBuffer: 2 * 1024 * 1024,
        timeout: stdin ? trialTimeout(45_000, 210_000) : trialTimeout(15_000, 20_000),
      }, (error, stdout) => {
        // Never surface stderr, stdout, paths or account details in a provider error.
        if (error) return reject(Error("grok_cli_unavailable"));
        try { resolve(JSON.parse(stdout)); } catch { reject(Error("grok_invalid_json")); }
      });
      child.stdin?.on("error", () => { /* exit status handled by execFile */ });
      child.stdin?.end(stdin);
    });
    await checkSubscription(run);
    signal.throwIfAborted();
    if (!allowed()) throw Error("grok_disabled");
    return parseGrokEnvelope(await run(GROK_ARGS, prompt));
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

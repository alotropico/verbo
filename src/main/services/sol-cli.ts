import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { CODING_MODEL } from "../../shared/models";
import { beginModelExchange } from "../runtime/model-exchange";

export const SOL_MODEL = CODING_MODEL.id;
export const SOL_EFFORT = CODING_MODEL.effort;
const instruction = "You generate code in a Verbo chat. Answer the user's coding request directly in Markdown with fenced code. Use only text supplied in this message. Do not call tools, access files or the web, run code or claim that changes were applied. If essential context is missing, ask for it.";

export function solArgs(legacy = false): string[] {
  return [
    "exec", "--model", SOL_MODEL,
    ...(legacy ? ["-c", `model_reasoning_effort="${SOL_EFFORT}"`] : ["--effort", SOL_EFFORT, "--no-subagents", "--no-read-memories"]),
    "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only",
    "-c", 'web_search="disabled"', "-c", "features.multi_agent=false",
    "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
    "-c", "features.apps=false", "-c", "features.hooks=false",
    "-c", "features.memories=false", "-c", "project_doc_max_bytes=0",
    "--json", "-",
  ];
}

function binary() {
  const win = process.platform === "win32";
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const native = paths.map((dir) => join(dir, win ? "codex.exe" : "codex")).find((file) => existsSync(file));
  if (native) return { file: native, legacy: false };
  // The npm Windows launcher is a shell script. Invoke its native binary directly.
  if (win && process.env.APPDATA && process.arch === "x64") {
    const file = join(process.env.APPDATA, "npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe");
    if (existsSync(file)) return { file, legacy: true };
  }
  throw Error("sol_cli_missing");
}

export function solResult(stdout: string) {
  let text = "";
  let completed = false;
  let usage: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | undefined;
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "turn.failed" || event.type === "error") throw Error("sol_failed");
    if (event.type === "turn.completed") { completed = true; usage = event.usage; }
    if (event.type === "item.started" || event.type === "item.completed") {
      if (!["agent_message", "reasoning"].includes(event.item?.type)) throw Error("sol_unexpected_action");
      if (event.type === "item.completed" && event.item.type === "agent_message") text = event.item.text;
    }
  }
  if (!completed || typeof text !== "string" || !text.trim() || text.length > 100_000) throw Error("sol_no_answer");
  return { text: text.trim(), prompt: usage?.input_tokens, generated: usage?.output_tokens,
    ...(usage?.total_tokens !== undefined ? { total: usage.total_tokens } : {}) };
}

export async function callSol(prompt: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { file, legacy } = binary();
  const cwd = await mkdtemp(join(tmpdir(), "verbo-sol-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/key|token|secret|password|^OPENAI_|^AZURE_|^CODEX_(?!HOME$)|^VERBO_|^ALO_|^ELECTRON_|^NODE_OPTIONS$/iu.test(key)));
    const run = (args: string[], input = "") => new Promise<string>((resolve, reject) => {
      const child = execFile(file, args, {
        cwd, env, signal, shell: false, windowsHide: true, encoding: "utf8", maxBuffer: 2 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        if (err) return reject(Error("sol_cli_failed"));
        resolve(input ? stdout : stdout + stderr);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
    if (!/logged in using ChatGPT/iu.test(await run(["login", "status"]))) throw Error("sol_sign_in_required");
    return solResult(await run(solArgs(legacy), prompt));
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

export async function generateCode(request: string, signal: AbortSignal, timeoutMs: number, generate = callSol) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const messages = [{ role: "system", content: instruction }, { role: "user", content: request }];
  const exchange = beginModelExchange(JSON.stringify({ model: SOL_MODEL, effort: SOL_EFFORT, messages }),
    { remoteFamily: CODING_MODEL.family, effectiveSettings: { model: SOL_MODEL, profileId: "coding", timeoutMs, tools: false }, queueWaitMs: 0 });
  let failure: Error | undefined;
  try {
    const scope = AbortSignal.any([signal, timeout]);
    const prompt = instruction + "\n\nUser request\n" + request;
    const response = await generate(prompt, scope);
    exchange?.remoteUsage(prompt, response);
    scope.throwIfAborted();
    exchange?.chunk({ model: SOL_MODEL, done: true, done_reason: "stop", message: { role: "assistant", content: response.text },
      prompt_eval_count: response.prompt, eval_count: response.generated });
    return response.text;
  } catch (error) {
    failure = Error(error instanceof Error && /^sol_[a-z_]+$/u.test(error.message) ? error.message : "sol_failed");
    throw failure;
  } finally {
    exchange?.finish(failure, signal.aborted, timeout.aborted);
  }
}

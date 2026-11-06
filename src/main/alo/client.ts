import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { BRIDGE_VERSION, MAX_FRAME_BYTES, bridgeResponseSchema, type BridgeRequest } from "./contracts";
import { aloRuntime } from "./runtime";
import { processOwnerBinding } from "./process-owner-binding";

type Input = Omit<BridgeRequest, "version" | "id">;

/** Local diagnostics only: never include request arguments, profiles, stdout or raw stderr. */
export class AloBridgeError extends Error {
  constructor(
    readonly diagnostic: {
      method: Input["method"];
      elapsedMs: number;
      exitCode: number | null;
      signal: string | null;
      code?: string;
      stderr: { bytes: number; codes: string[]; truncated: boolean };
    },
  ) {
    super(`Alo process failed: ${JSON.stringify(diagnostic)}`);
    this.name = "AloBridgeError";
  }
}

function processFailure(
  input: Input,
  started: number,
  exitCode: number | null,
  signal: string | null,
  stderr: string,
  stderrBytes: number,
  error?: Error & { code?: string },
): AloBridgeError {
  return new AloBridgeError({
    method: input.method,
    elapsedMs: Math.round(performance.now() - started),
    exitCode,
    signal,
    ...(error?.code ? { code: error.code } : {}),
    // Preserve only known OS/Node error identifiers; arbitrary stderr may contain secrets or file text.
    stderr: {
      bytes: stderrBytes,
      codes: [
        ...new Set(
          stderr.match(/\b(?:EACCES|EPERM|ENOENT|ETIMEDOUT|EPIPE|ENOBUFS|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION)\b/gu) ?? [],
        ),
      ],
      truncated: stderrBytes > 2048,
    },
  });
}

export function reportAloFailure(error: unknown): void {
  if (error instanceof AloBridgeError) console.warn("Alo bridge failure", error.diagnostic);
}

function decode(output: string, id: string): unknown {
  const response = bridgeResponseSchema.parse(JSON.parse(output));
  if (response.id !== id) throw new Error("Alo response identity mismatch.");
  if (!response.ok) throw new Error(response.error.summary);
  return response.result;
}
function encode(input: Input): { id: string; frame: string } {
  const id = randomUUID();
  const frame = JSON.stringify({ version: BRIDGE_VERSION, id, ...input });
  if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("Alo request exceeds its bound.");
  return { id, frame };
}
/** Synchronous only for the existing synchronous catalog/settings read boundary. */
export function aloCallSync(input: Input): unknown {
  const runtime = aloRuntime();
  const { id, frame } = encode(input);
  const started = performance.now();
  const child = spawnSync(runtime.node, [runtime.entry, "--machine", "--profile", runtime.profile], {
    input: frame,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 10000,
    maxBuffer: MAX_FRAME_BYTES,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (child.error || child.status !== 0)
    throw processFailure(
      input,
      started,
      child.status,
      child.signal,
      child.stderr?.slice(0, 2048) ?? "",
      Buffer.byteLength(child.stderr ?? ""),
      child.error,
    );
  return decode(child.stdout, id);
}
export async function aloCall(input: Input, signal?: AbortSignal): Promise<unknown> {
  if (input.method === "invoke" || input.method === "operations.decide") {
    const isProcessRequest =
      input.method === "invoke" &&
      input.name === "projects.cli" &&
      input.args &&
      typeof input.args === "object" &&
      "tier" in input.args &&
      input.args.tier === "process-control";
    const binding = await processOwnerBinding(Boolean(isProcessRequest));
    if (binding) input = { ...input, context: { ...input.context, processBinding: binding } };
  }
  signal?.throwIfAborted();
  const runtime = aloRuntime();
  const { id, frame } = encode(input);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(runtime.node, [runtime.entry, "--machine", "--profile", runtime.profile], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    const output: Buffer[] = [];
    let stderr = "",
      stderrBytes = 0;
    let bytes = 0,
      settled = false;
    let pendingFailure: Error | undefined;
    function stop(error: Error): void {
      if (settled || pendingFailure) return;
      pendingFailure = error;
      child.kill();
    }
    const abort = (): void => stop(new Error("Alo call cancelled."));
    const timer = setTimeout(
      () => stop(processFailure(input, started, null, null, stderr, stderrBytes, Object.assign(new Error(), { code: "ETIMEDOUT" }))),
      75000,
    );
    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) {
        reject(error);
        return;
      }
      try {
        resolve(decode(Buffer.concat(output).toString("utf8"), id));
      } catch (failure) {
        reject(failure);
      }
    }
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => stop(processFailure(input, started, null, null, stderr, stderrBytes, error)));
    child.stdin.on("error", (error) => stop(processFailure(input, started, null, null, stderr, stderrBytes, error)));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_FRAME_BYTES) stop(new Error("Alo response exceeds its bound."));
      else output.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderr.length < 2048) stderr += chunk.toString("utf8").slice(0, 2048 - stderr.length);
    });
    child.on("close", (code, signal) =>
      finish(pendingFailure ?? (code === 0 ? undefined : processFailure(input, started, code, signal, stderr, stderrBytes))),
    );
    if (signal?.aborted) abort();
    else child.stdin.end(frame);
  });
}

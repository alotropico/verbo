import { trialTimeout } from "../hidden-test";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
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

function parseResponse(output: string, id: string) {
  const response = bridgeResponseSchema.parse(JSON.parse(output));
  if (response.id !== id) throw new Error("Alo response identity mismatch.");
  return response;
}
function decode(output: string, id: string): unknown {
  const response = parseResponse(output, id);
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
    timeout: trialTimeout(10_000, 120_000),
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
  if (closing) throw new Error("Alo is shutting down.");
  return new Promise((resolve, reject) => {
    const abort = (): void => cancel(request, new Error("Alo call cancelled."));
    const timer = setTimeout(() => {
      cancel(request, processFailure(input, request.started, null, null, "", 0, Object.assign(new Error(), { code: "ETIMEDOUT" })));
    }, trialTimeout(75_000, 5 * 60_000));
    const request: Pending = {
      runtime, input, id, frame, started: performance.now(), resolve, reject,
      dispose: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      },
    };
    signal?.addEventListener("abort", abort, { once: true });
    queue.push(request);
    pump();
  });
}

type Runtime = ReturnType<typeof aloRuntime>;
type Pending = {
  runtime: Runtime;
  input: Input;
  id: string;
  frame: string;
  started: number;
  dispose: () => void;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};
type Worker = {
  runtime: Runtime;
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  stopping: boolean;
  active?: Pending;
  failure?: Error;
};
const queue: Pending[] = [];
let worker: Worker | undefined;
let closing: Promise<void> | undefined;

function terminate(owner: Worker, error: Error): void {
  owner.failure ??= error;
  owner.stopping = true;
  owner.child.kill();
}

function cancel(request: Pending, error: Error): void {
  if (worker?.active === request) {
    // Reap the interrupted child before settling. Never resubmit an active frame.
    terminate(worker, error);
    return;
  }
  const index = queue.indexOf(request);
  if (index < 0) return;
  queue.splice(index, 1);
  request.dispose();
  request.reject(error);
}

function launch(runtime: Runtime): Worker {
  const child = spawn(runtime.node, [runtime.entry, "--machine-stream", "--profile", runtime.profile], {
    windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const owner: Worker = { runtime, child, closed, stopping: false };
  let stderr = "", stderrBytes = 0, bytes = 0;
  const chunks: Buffer[] = [];
  const onError = (error: Error): void => {
    const request = owner.active;
    terminate(owner, request ? processFailure(request.input, request.started, null, null, stderr, stderrBytes, error) : error);
  };
  child.on("error", onError);
  child.stdin.on("error", onError);
  child.stdout.on("error", onError);
  child.stderr.on("error", onError);
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderr.length < 2048) stderr += chunk.toString("utf8").slice(0, 2048 - stderr.length);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (owner.stopping) return;
    const request = owner.active;
    const newline = chunk.indexOf(10);
    const part = newline < 0 ? chunk : chunk.subarray(0, newline);
    bytes += part.length;
    if (!request || bytes > MAX_FRAME_BYTES || (newline >= 0 && newline !== chunk.length - 1)) {
      terminate(owner, new Error("Unexpected or oversized Alo response."));
      return;
    }
    chunks.push(part);
    if (newline < 0) return;
    let response: ReturnType<typeof parseResponse>;
    try {
      response = parseResponse(Buffer.concat(chunks, bytes).toString("utf8"), request.id);
    } catch {
      terminate(owner, new Error("Invalid or mismatched Alo response."));
      return;
    }
    chunks.length = 0;
    bytes = stderrBytes = 0;
    stderr = "";
    owner.active = undefined;
    request.dispose();
    if (response.ok) request.resolve(response.result);
    else request.reject(new Error(response.error.summary));
    pump();
  });
  child.once("close", (code, signal) => {
    if (worker === owner) worker = undefined;
    const request = owner.active;
    if (request) {
      request.dispose();
      request.reject(owner.failure ?? processFailure(request.input, request.started, code, signal, stderr, stderrBytes));
    }
    pump();
  });
  return owner;
}

function retire(owner: Worker): void {
  if (owner.stopping) return;
  owner.stopping = true;
  owner.child.stdin.end();
  const timer = setTimeout(() => owner.child.kill(), 1500);
  void owner.closed.then(() => clearTimeout(timer));
}

function pump(): void {
  if (closing || worker?.active || worker?.stopping || !queue.length) return;
  const next = queue[0]!;
  const { node, entry, profile } = next.runtime;
  if (worker && (worker.runtime.node !== node || worker.runtime.entry !== entry || worker.runtime.profile !== profile)) {
    retire(worker);
    return;
  }
  queue.shift();
  try {
    worker ??= launch(next.runtime);
    worker.active = next;
    worker.child.stdin.write(next.frame + "\n");
  } catch (error) {
    if (worker) terminate(worker, error as Error);
    else {
      next.dispose();
      next.reject(error as Error);
      queueMicrotask(pump);
    }
  }
}

/** Loading modules is independent of database access and never blocks showing the window. */
export function startAloBridge(): void {
  if (!closing && !worker) worker = launch(aloRuntime());
}

export function stopAloBridge(): Promise<void> {
  if (closing) return closing;
  const error = new Error("Alo is shutting down.");
  for (const request of queue.splice(0)) {
    request.dispose();
    request.reject(error);
  }
  if (!worker) return Promise.resolve();
  if (worker.active) terminate(worker, error);
  else retire(worker);
  closing = worker.closed.finally(() => { closing = undefined; });
  return closing;
}

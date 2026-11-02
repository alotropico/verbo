import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { activeInvocation } from "../agents/policy";
import { inferenceMeasurements } from "../runtime/prompt-eval";

const RESPONSE_BYTES = 64 * 1024;
const SET_BYTES = 8 * 1024 * 1024;
const used = new Map<string, number>();

/** Fixture-only, single-reader observation. Never imported by the application. */
export function traceModelResponse(response: Response, input: { file: string; caseId: string; profile: string; started: number }): Response {
  const evidence = relative(resolve(".tmp"), resolve(input.file));
  const profile = relative(resolve(input.profile), resolve(process.env.VERBO_ALO_PROFILE ?? "."));
  if (!evidence || evidence.startsWith("..") || isAbsolute(evidence) || profile !== "alo.sqlite")
    throw new Error("Model response tracing requires local evidence and the owned fixture profile.");
  const invocation = activeInvocation();
  const measurement = inferenceMeasurements.list().at(-1);
  const identity = {
    case: input.caseId,
    requestId: measurement?.requestId,
    turnId: measurement?.turnId,
    invocationId: invocation?.id ?? measurement?.invocationId,
    attribution: invocation?.attribution ?? measurement?.attribution,
    agentId: invocation?.agentId ?? measurement?.agentId,
    queueWaitMs: measurement?.queueWaitMs,
    status: response.status,
    contentType: response.headers.get("content-type"),
  };
  const hash = createHash("sha256");
  const retained: Buffer[] = [];
  const framing: number[] = [];
  let bytes = 0;
  let captured = 0;
  let finished = false;
  const finish = (end: string): void => {
    if (finished) return;
    finished = true;
    const raw = Buffer.concat(retained).toString("utf8");
    const lines = raw.split("\n");
    const tail = lines.pop() ?? "";
    let done = false;
    let malformedLines = 0;
    let providerError: string | undefined;
    let completion: Record<string, unknown> | undefined;
    for (const line of [...lines, ...(tail.trim() ? [tail] : [])]) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        if (typeof value.error === "string") providerError = value.error;
        if (value.done === true) {
          done = true;
          completion = Object.fromEntries(
            ["prompt_eval_count", "eval_count", "total_duration", "load_duration", "prompt_eval_duration", "eval_duration", "done_reason"]
              .filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
          );
        }
      } catch { malformedLines += 1; }
    }
    appendFileSync(input.file, JSON.stringify({
      ...identity, kind: "response", end, elapsedMs: performance.now() - input.started,
      bytes, captured, truncated: captured < bytes, sha256: hash.digest("hex"), framing,
      framingTruncated: framing.length === 512, raw, pendingTail: tail, done, malformedLines, providerError, completion,
      classificationComplete: captured === bytes,
    }) + "\n");
  };
  if (!response.body) { finish("empty-body"); return response; }
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) { finish("eof"); reader.releaseLock(); controller.close(); return; }
        const chunk = next.value;
        bytes += chunk.byteLength;
        hash.update(chunk);
        if (framing.length < 512) framing.push(chunk.byteLength);
        const room = Math.max(0, Math.min(RESPONSE_BYTES - captured, SET_BYTES - (used.get(input.file) ?? 0)));
        const keep = Math.min(room, chunk.byteLength);
        if (keep) {
          retained.push(Buffer.from(chunk.subarray(0, keep)));
          captured += keep;
          used.set(input.file, (used.get(input.file) ?? 0) + keep);
        }
        controller.enqueue(chunk);
      } catch (error) { finish(`read-error:${error instanceof Error ? error.name : "unknown"}`); reader.releaseLock(); controller.error(error); }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { finish("consumer-cancelled"); reader.releaseLock(); }
    },
  }), { status: response.status, statusText: response.statusText, headers: response.headers });
}

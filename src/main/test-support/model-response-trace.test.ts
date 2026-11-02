import { mkdtempSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { traceModelResponse } from "./model-response-trace";

afterEach(() => vi.unstubAllEnvs());

it("observes split bytes through one reader without changing a response or its error framing", async () => {
  const directory = mkdtempSync(resolve(".tmp/scratch/2026-10-29-response-trace-"));
  const file = join(directory, "trace.jsonl");
  vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "alo.sqlite"));
  const bytes = ['{"error":"XML ', 'syntax error"}'];
  const body = new ReadableStream({ start(controller) {
    for (const chunk of bytes) controller.enqueue(new TextEncoder().encode(chunk));
    controller.close();
  } });
  const response = traceModelResponse(new Response(body, { status: 500 }), { file, caseId: "fixture", profile: directory, started: performance.now() });
  expect(response.status).toBe(500);
  expect(await response.text()).toBe(bytes.join(""));
  const record = JSON.parse(readFileSync(file, "utf8"));
  expect(record).toMatchObject({ bytes: 28, captured: 28, truncated: false, providerError: "XML syntax error", end: "eof" });
  expect(record.framing).toEqual(bytes.map((chunk) => Buffer.byteLength(chunk)));
});

it("bounds capture while preserving all delivered bytes and rejects nonfixture tracing", async () => {
  const directory = mkdtempSync(resolve(".tmp/scratch/2026-10-29-response-trace-"));
  const file = join(directory, "trace.jsonl");
  vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "alo.sqlite"));
  const text = "x".repeat(70_000);
  const response = traceModelResponse(new Response(text), { file, caseId: "fixture", profile: directory, started: performance.now() });
  expect(await response.text()).toBe(text);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ bytes: 70_000, captured: 65_536, truncated: true, classificationComplete: false });
  expect(() => traceModelResponse(new Response("private"), { file: resolve("outside.jsonl"), caseId: "fixture", profile: directory, started: 0 })).toThrow("owned fixture");
});

import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aloCall, aloCallSync, AloBridgeError, startAloBridge, stopAloBridge } from "./client";

let directory: string | undefined;
afterEach(async () => {
  await stopAloBridge();
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

const input = { method: "settings.read" as const, context: { actor: "ui" as const, threadId: "fixture" } };

function fixture(source: string): void {
  directory = mkdtempSync(join(tmpdir(), "verbo-alo-client-"));
  const entry = join(directory, "child.cjs");
  writeFileSync(entry, source);
  vi.stubEnv("VERBO_ALO_NODE", process.execPath);
  vi.stubEnv("VERBO_ALO_ENTRY", entry);
  vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "profile.sqlite"));
}

it("retains bounded process diagnostics without exposing stderr secrets or request data", async () => {
  fixture(`process.stderr.write('EPERM secret-token private-file-content '.repeat(500)); process.exitCode = 7;`);
  for (const call of [() => aloCallSync(input), () => aloCall(input)]) {
    let failure: unknown;
    try {
      await call();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AloBridgeError);
    const error = failure as AloBridgeError;
    expect(error.diagnostic).toMatchObject({ method: "settings.read", exitCode: 7, stderr: { codes: ["EPERM"], truncated: true } });
    expect(error.diagnostic.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(error.message).not.toMatch(/secret-token|private-file-content|fixture|profile.sqlite/);
    expect(error.message.length).toBeLessThan(500);
  }
});

it("identifies missing runtime failures in both clients", async () => {
  fixture("");
  vi.stubEnv("VERBO_ALO_NODE", join(directory!, "missing-node.exe"));
  expect(() => aloCallSync(input)).toThrow(AloBridgeError);
  await expect(aloCall(input)).rejects.toMatchObject({ name: "AloBridgeError", diagnostic: { code: "ENOENT" } });
});

it("reaps its owned child before cancellation settles", async () => {
  fixture(
    `require('node:fs').writeFileSync(require('node:path').join(__dirname, 'pid'), String(process.pid)); setInterval(() => {}, 1000);`,
  );
  const controller = new AbortController();
  const completion = aloCall(input, controller.signal);
  const rejection = expect(completion).rejects.toThrow("Alo call cancelled.");
  try {
    await vi.waitFor(() => expect(existsSync(join(directory!, "pid"))).toBe(true));
    const pid = Number(readFileSync(join(directory!, "pid"), "utf8"));
    controller.abort();
    await rejection;
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    controller.abort();
    await rejection;
  }
});

const streamingFixture = `
const fs = require("node:fs");
const path = require("node:path");
const log = path.join(__dirname, "frames");
let busy = false;
if (!process.argv.includes("--machine-stream")) process.exit(3);
require("node:readline").createInterface({input:process.stdin}).on("line", (line) => {
  const {id,context:{threadId}}=JSON.parse(line);
  fs.appendFileSync(log,threadId+"\\n");
  if (busy) process.exit(4);
  busy = true;
  if (threadId === "crash") process.exit(5);
  if (threadId === "wait") return;
  const output=JSON.stringify({version:2,id:threadId==="wrong"?"other":id,ok:true,
    result:{pid:process.pid,threadId,profile:process.argv.at(-1)}});
  process.stdout.write(output.slice(0,10));
  setTimeout(()=>{busy=false;process.stdout.write(output.slice(10)+"\\n")},20);
});
`;

const request = (threadId: string, signal?: AbortSignal) =>
  aloCall({ ...input, context: { ...input.context, threadId } }, signal) as
    Promise<{ pid: number; threadId: string; profile: string }>;

it("preloads one worker, serializes frames, drops a queued cancellation and closes on shutdown", async () => {
  fixture(streamingFixture);
  startAloBridge();
  const first = request("first");
  const controller = new AbortController();
  const cancelled = expect(request("cancelled", controller.signal)).rejects.toThrow("cancelled");
  const next = request("next");
  controller.abort();
  await cancelled;
  const [a, b] = await Promise.all([first, next]);
  expect(a.pid).toBe(b.pid);
  expect(readFileSync(join(directory!, "frames"), "utf8")).toBe("first\nnext\n");
  await stopAloBridge();
  expect(() => process.kill(a.pid, 0)).toThrow();
});

it.each(["crash", "wrong", "wait"])("recovers after %s without replaying the active frame", async (mode) => {
  fixture(streamingFixture);
  const controller = new AbortController();
  const failure = expect(request(mode, controller.signal)).rejects.toThrow();
  const next = request("next");
  if (mode === "wait") {
    await vi.waitFor(() => expect(existsSync(join(directory!, "frames"))).toBe(true));
    controller.abort();
  }
  await failure;
  await expect(next).resolves.toMatchObject({ threadId: "next" });
  expect(readFileSync(join(directory!, "frames"), "utf8")).toBe(mode + "\nnext\n");
});

it("does not reuse a worker across profiles", async () => {
  fixture(streamingFixture);
  const first = await request("one");
  const other = join(directory!, "other.sqlite");
  vi.stubEnv("VERBO_ALO_PROFILE", other);
  const second = await request("two");
  expect(second.profile).toBe(other);
  expect(second.pid).not.toBe(first.pid);
});

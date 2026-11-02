import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aloCall, aloCallSync, AloBridgeError } from "./client";

let directory: string | undefined;
afterEach(() => {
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

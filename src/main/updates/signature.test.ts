import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyUpdateSignature } from "./signature";
import { createUpdateShutdown } from "./shutdown";

it("rejects an unsigned executable through the real hidden PowerShell boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "verbo-update-signature-")),
    file = join(root, "literal'-$update.exe");
  try {
    writeFileSync(file, "unsigned fixture");
    expect(await verifyUpdateSignature(["Fixture"], file)).not.toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires a valid embedded signature from the configured publisher and fails closed on verifier errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "verbo-update-subject-")),
    file = join(root, "fixture.exe"),
    other = join(root, "other.exe");
  writeFileSync(file, "fixture");
  writeFileSync(other, "other");
  const valid = { status: 0, type: 1, path: file, subject: "CN=Fixture, O=Publisher, C=UY" };
  try {
    expect(await verifyUpdateSignature(["CN=Fixture, O=Publisher"], file, async () => valid)).toBeNull();
    for (const changed of [{ status: 1 }, { type: 2 }, { path: other }, { subject: "CN=Different" }])
      expect(await verifyUpdateSignature(["Fixture"], file, async () => ({ ...valid, ...changed }))).not.toBeNull();
    expect(
      await verifyUpdateSignature(["Fixture"], file, async () => {
        throw new Error("PowerShell blocked");
      }),
    ).not.toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("blocks a busy restart before effects and stops admission, processes and services in order", async () => {
  let busy = true;
  const sequence: string[] = [];
  const stop = createUpdateShutdown({
    busy: () => busy,
    stopAdmission: () => sequence.push("admission"),
    stopProcesses: async () => {
      sequence.push("processes");
    },
    stopServices: async () => {
      sequence.push("services");
    },
  });
  await expect(stop()).rejects.toThrow("active chats");
  expect(sequence).toEqual([]);
  busy = false;
  await stop();
  await stop();
  expect(sequence).toEqual(["admission", "processes", "services"]);
});

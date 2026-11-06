import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readSettingsFile, updateSettingsFile } from "./settings-file";

const recover = (raw: unknown): Record<string, unknown> => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {});

it("orders concurrent patches and subsequent reads without losing unrelated fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "verbo-settings-file-"));
  try {
    const file = join(directory, "settings.json");
    await writeFile(file, JSON.stringify({ model: "original", temperature: 0.1 }));
    const first = updateSettingsFile(file, recover, (current) => ({ ...current, model: "new" }));
    const second = updateSettingsFile(file, recover, (current) => ({ ...current, temperature: 0.9 }));
    const latest = readSettingsFile(file, recover);
    await Promise.all([first, second]);
    expect(await latest).toEqual({ model: "new", temperature: 0.9 });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(await latest);
    expect(await readdir(directory)).toEqual(["settings.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("preserves the last file after a validation failure and allows the next write to recover", async () => {
  const directory = await mkdtemp(join(tmpdir(), "verbo-settings-file-"));
  try {
    const file = join(directory, "settings.json");
    await writeFile(file, '{"keep":true}');
    const invalid = updateSettingsFile(file, recover, () => {
      throw new Error("invalid");
    });
    const next = updateSettingsFile(file, recover, (current) => ({ ...current, added: true }));
    await expect(invalid).rejects.toThrow("invalid");
    expect(await next).toEqual({ keep: true, added: true });
    expect(await readdir(directory)).toEqual(["settings.json"]);
    await writeFile(file, "broken JSON");
    await expect(readSettingsFile(file, recover)).rejects.toThrow("invalid JSON");
    await expect(updateSettingsFile(file, recover, () => ({ lost: true }))).rejects.toThrow("invalid JSON");
    expect(await readFile(file, "utf8")).toBe("broken JSON");
    const backups = (await readdir(directory)).filter((name) => name.startsWith("settings.json.corrupt-"));
    expect(backups.length).toBeGreaterThan(0);
    expect(await readFile(join(directory, backups[0]!), "utf8")).toBe("broken JSON");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("does not replace unreadable settings with defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "verbo-settings-unreadable-"));
  try {
    await expect(updateSettingsFile(directory, recover, () => ({ lost: true }))).rejects.toThrow("could not be read");
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

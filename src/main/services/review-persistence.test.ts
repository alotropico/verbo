import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadSettingsReportAsync, patchSettingsAsync } from "./settings-store";
import { readProjectDescriptions, saveProjectDescription } from "./project-descriptions";
import { loadVoiceSettingsAsync, saveVoiceSettingsAsync } from "../voice/settings-store";

let directory = "";
vi.mock("electron", () => ({ app: { getPath: () => directory } }));
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("reports corrupt settings and blocks autosave without replacing the original", async () => {
  directory = await mkdtemp(join(tmpdir(), "verbo-review-settings-"));
  const file = join(directory, "settings.json");
  await writeFile(file, "{truncated role prompts");
  expect((await loadSettingsReportAsync()).issues.join(" ")).toContain("invalid JSON");
  await expect(patchSettingsAsync({ model: "new" })).rejects.toThrow("invalid JSON");
  expect(await readFile(file, "utf8")).toBe("{truncated role prompts");
});

it("recovers valid project descriptions independently of malformed entries", async () => {
  directory = await mkdtemp(join(tmpdir(), "verbo-review-descriptions-"));
  const file = join(directory, "descriptions.json"),
    id = "00000000-0000-4000-8000-000000000001";
  await writeFile(file, JSON.stringify({ [id]: "Keep me", invalid: 42 }));
  expect(await readProjectDescriptions(file)).toEqual({ [id]: "Keep me" });
  expect(await saveProjectDescription(file, "00000000-0000-4000-8000-000000000002", "New")).toHaveProperty(id, "Keep me");
});

it("merges independent voice patches so a later settings edit preserves chat mute and voice", async () => {
  directory = await mkdtemp(join(tmpdir(), "verbo-review-voice-"));
  await saveVoiceSettingsAsync({ voiceId: "fixture-voice", speakReplies: false });
  await saveVoiceSettingsAsync({ silenceSendMs: 1500 });
  expect(await loadVoiceSettingsAsync()).toMatchObject({ voiceId: "fixture-voice", speakReplies: false, silenceSendMs: 1500 });
});

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { app } from "electron";
import { recoverVoiceSettings, voiceSettingsSchema, type VoiceSettings } from "../../shared/voice-settings";
import { readSettingsFile, updateSettingsFile } from "../services/settings-file";

function settingsPath(): string {
  return join(app.getPath("userData"), "voice-settings.json");
}

export function loadVoiceSettingsAsync(): Promise<VoiceSettings> {
  return readSettingsFile(settingsPath(), recoverVoiceSettings);
}

export function saveVoiceSettingsAsync(settings: Partial<VoiceSettings>): Promise<VoiceSettings> {
  const patch = voiceSettingsSchema.partial().parse(settings);
  return updateSettingsFile(settingsPath(), recoverVoiceSettings, (current) => voiceSettingsSchema.parse({ ...current, ...patch }));
}

export function loadVoiceSettings(): VoiceSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as unknown;
    return recoverVoiceSettings(raw);
  } catch {
    return recoverVoiceSettings(undefined);
  }
}

export function saveVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const parsed = voiceSettingsSchema.parse(settings);
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(parsed, null, 2), "utf8");
  return parsed;
}

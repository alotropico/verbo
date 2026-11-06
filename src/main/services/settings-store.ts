import type { RolePrompts } from "../../shared/role-prompts";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { app } from "electron";
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from "../../shared/config";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { recoverSettings, type SettingsRecovery } from "../../shared/settings-recovery";
import { readSettingsFile, updateSettingsFile } from "./settings-file";

let savedRolePrompts: RolePrompts | undefined;
export function readRolePrompts(): RolePrompts {
  if (savedRolePrompts === undefined) savedRolePrompts = loadSettings().rolePrompts ?? {};
  return savedRolePrompts;
}
function remember(settings: ChatSettings): ChatSettings {
  savedRolePrompts = settings.rolePrompts ?? {};
  return settings;
}

function settingsPath(): string {
  return join(app.getPath("userData"), "settings.json");
}

export function loadSettingsReportAsync(): Promise<SettingsRecovery> {
  return readSettingsFile(settingsPath(), (raw) =>
    raw === undefined ? { settings: { ...DEFAULT_CHAT_SETTINGS }, issues: [] } : recoverSettings(raw),
  )
    .then((report) => {
      remember(report.settings);
      return report;
    })
    .catch((error: unknown) => {
      return {
        settings: { ...DEFAULT_CHAT_SETTINGS },
        issues: [
          error instanceof Error ? error.message : "Saved settings could not be read; saving is blocked until the file can be read.",
        ],
      };
    });
}

export function patchSettingsAsync(patch: Partial<ChatSettings>): Promise<ChatSettings> {
  return updateSettingsFile(
    settingsPath(),
    (raw) => recoverSettings(raw).settings,
    (current) => chatSettingsSchema.parse({ ...current, ...patch }),
  ).then(remember);
}

export function saveSettingsAsync(settings: ChatSettings): Promise<ChatSettings> {
  return updateSettingsFile(
    settingsPath(),
    (raw) => recoverSettings(raw).settings,
    () => chatSettingsSchema.parse(settings),
  ).then(remember);
}

export function loadSettingsReport(): SettingsRecovery {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as unknown;
    return recoverSettings(raw);
  } catch (error) {
    return {
      settings: { ...DEFAULT_CHAT_SETTINGS },
      issues:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? []
          : ["Saved settings could not be read. The file was kept; repair or restore it before saving."],
    };
  }
}

export function loadSettings(): ChatSettings {
  return remember(loadSettingsReport().settings);
}

export function saveSettings(settings: ChatSettings): ChatSettings {
  const parsed = chatSettingsSchema.parse(settings);
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(parsed, null, 2), "utf8");
  return remember(parsed);
}

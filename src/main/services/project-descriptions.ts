import { z } from "zod";
import { readSettingsFile, updateSettingsFile } from "./settings-file";

const descriptions = z.record(z.string().uuid(), z.string().max(4000));
const recover = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([id, value]) => z.string().uuid().safeParse(id).success && z.string().max(4000).safeParse(value).success),
  ) as Record<string, string>;
};
export function readProjectDescriptions(path: string): Promise<Record<string, string>> {
  return readSettingsFile(path, recover);
}
export function saveProjectDescription(path: string, id: string, description: string): Promise<Record<string, string>> {
  return updateSettingsFile(path, recover, (current) => descriptions.parse({ ...current, [id]: description }));
}

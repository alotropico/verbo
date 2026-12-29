import { app } from "electron";
import { globalAlo } from "./global-runtime.mjs";
import { isAbsolute, join } from "node:path";
/** Always Alo-only. Overrides select isolated test/development paths, never a local fallback. */
export function aloRuntime(): { node: string; entry: string; profile: string } {
  const node = process.env.VERBO_ALO_NODE,
    entry = process.env.VERBO_ALO_ENTRY,
    profile = process.env.VERBO_ALO_PROFILE;
  if (node || entry || profile) {
    if (app?.isPackaged) throw new Error("Packaged Verbo requires global Alo. Clear the development runtime overrides.");
    if (!node || !entry || !profile || ![node, entry, profile].every(isAbsolute))
      throw new Error("Alo overrides require three absolute runtime, entry and profile paths.");
    return { node, entry, profile };
  }
  const appData = app.getPath("appData");
  return { ...globalAlo(appData), profile: join(appData, "alo", "alo.sqlite") };
}

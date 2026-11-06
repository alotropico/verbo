import type { EntitySaveResult, EntitySettings, RegisteredProject } from "../../shared/application-registration";
import type { FileScopeRecord } from "../../shared/files";
import type { saveCommandOverride } from "../db/command-overrides";
import { effectiveProjectScope } from "../files/project-access";
import { aloCall } from "./client";
import type { BridgeRequest } from "./contracts";
import { commandSettingsSnapshot } from "./registry";

type SaveResults = {
  "settings.save": ReturnType<typeof saveCommandOverride>;
  "settings.applications.save": EntitySaveResult;
  "settings.applications.remove": EntitySaveResult;
  "settings.project-preferences.save": EntitySaveResult;
  "settings.project-import.save": EntitySaveResult;
};
type SettingsClient = {
  commands: () => Promise<ReturnType<typeof commandSettingsSnapshot>>;
  entities: (module?: "projects" | "software") => Promise<EntitySettings>;
  save: <Method extends keyof SaveResults>(method: Method, args: unknown) => Promise<SaveResults[Method]>;
  reset: (nodeId: string) => Promise<void>;
};

/** UI Settings calls share arrival order, including each complete two-part entity read.
 * Model admission/catalogue paths retain their existing authority and sync contracts.
 */
export function createSettingsClient(call = aloCall): SettingsClient {
  let tail = Promise.resolve();
  const ordered = <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const read = async <Value>(method: BridgeRequest["method"], args: unknown = {}): Promise<Value> => {
    const result = await call({ method, args, context: { actor: "ui", threadId: "alo-settings" } }, AbortSignal.timeout(10_000));
    if (result && typeof result === "object" && "status" in result && result.status === "error" && "summary" in result)
      throw new Error(String(result.summary));
    return result as Value;
  };
  return {
    commands: () => ordered(async () => commandSettingsSnapshot(await read("settings.read"))),
    entities: (module) =>
      ordered(async (): Promise<EntitySettings> => {
        const settings = await read<Omit<EntitySettings, "projects"> & { projects: RegisteredProject[] }>("settings.entities.read");
        // Applications needs saved registrations only, never project write-access discovery.
        if (module === "software") return { ...settings, projects: [] };
        const { scopes } = await read<{ scopes: FileScopeRecord[] }>("settings.scopes.read");
        return {
          ...settings,
          projects: settings.projects.map((project) => ({
            ...project,
            write: effectiveProjectScope(project.path, scopes)?.write ?? false,
          })),
        };
      }),
    save: <Method extends keyof SaveResults>(method: Method, args: unknown) => ordered(() => read<SaveResults[Method]>(method, args)),
    reset: (nodeId: string) =>
      ordered(async (): Promise<void> => {
        await read("settings.reset", { nodeId });
      }),
  };
}

export const settingsClient = createSettingsClient();

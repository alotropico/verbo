import type { DatabaseSync } from "node:sqlite";
import type {
  ActionCatalogEntry,
  ActionsOverview,
  ActionsOverviewScope,
} from "../../shared/actions-overview";
import type { AgsCheckConfig } from "../db/ags-check";
import { aloDataAsync } from "../alo/data-client";
import { settingsClient } from "../alo/settings";

export async function buildActionsOverview(_database: DatabaseSync, scope?: ActionsOverviewScope): Promise<ActionsOverview> {
  void _database;
  const settings = scope ? undefined : await settingsClient.commands();
  const entries = settings?.entries ?? [];
  const catalog: ActionCatalogEntry[] = settings?.nodes.map((node) => {
    const entry = entries.find((entry) => entry.id === node.id);
    return { id: node.id, description: node.description,
      kind: entry?.kind ?? "category", ...(entry?.approval ? { approval: entry.approval } : {}) };
  }) ?? [];
  const history = scope === "ags" ? [] : await aloDataAsync<ActionsOverview["history"]>("history.read", { limit: scope === "history" ? 12 : 40 });
  const projects = scope ? [] : await aloDataAsync<ActionsOverview["projects"]>("settings.projects.list");
  const agsHosts = scope === "history" ? [] : await aloDataAsync<ActionsOverview["agsHosts"]>("settings.ags-hosts.list");
  const check = scope === "history" ? { configured: false, path: null } : await aloDataAsync<AgsCheckConfig>("settings.ags-check.read");
  return {
    catalog,
    history,
    projects,
    agsHosts,
    agsCheckConfigured: check.configured,
    agsCheckPath: check.path,
  };
}

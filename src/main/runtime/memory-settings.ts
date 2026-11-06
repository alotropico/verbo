import type { DatabaseSync } from "node:sqlite";
import { aloDataAsync } from "../alo/data-client";
import { aloContext } from "../alo/context";
import { type MemoryFailure, type MemorySuccess } from "../db/memory";
import type { MemoryUsage, MemoryChange, MemoryRecord, MemoryInclusion, MemoryScope } from "../../shared/memory";
import type { AgentId } from "../../shared/workflows";

/** Apply category and recipient filters before pagination, so each settings view has complete pages. */
export async function readMemorySettings(query: {
  inclusion?: MemoryInclusion;
  audience?: AgentId;
  scope?: MemoryScope;
  threadId?: string;
  offset?: number;
}): Promise<{ entries: MemoryRecord[]; more: boolean; usage: MemoryUsage; changes: MemoryChange[] }> {
  const page = await aloDataAsync<{ entries: MemoryRecord[]; more: boolean }>("memory.store", {
    operation: "list",
    args: { ...query, limit: 100, unassignedFirst: true },
  });
  const [usage, changes] = await Promise.all([
    aloDataAsync<MemoryUsage>("memory.store", { operation: "usage", args: { audience: query.audience } }),
    aloDataAsync<MemoryChange[]>("memory.store", { operation: "changes", args: { limit: 20 } }),
  ]);
  return { ...page, usage, changes };
}

/** Preserve the Settings response shape while sharing the authoritative dispatcher. */
export async function executeMemorySettingsAction(
  database: DatabaseSync,
  action: "memory.add" | "memory.update" | "memory.remove",
  args: Record<string, unknown>,
): Promise<(MemorySuccess | MemoryFailure) & { usage: MemoryUsage }> {
  const threadId = typeof args.threadId === "string" ? args.threadId : "settings";
  return aloDataAsync("memory.settings.action", { action, args }, threadId, aloContext({ actor: "ui", threadId }, database, args));
}

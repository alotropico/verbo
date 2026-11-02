import type { DatabaseSync } from "node:sqlite";
import { createAloRegistry } from "../alo/registry";
import type { MemoryStore } from "../db/memory";
import type { ScopeStore } from "../db/scopes";
import type { CapabilityRegistry } from "./registry";
import { getVisualRunner } from "../runner/session";
import { restrictVisualRunnerRegistry } from "../runner/registry";
export function createProductionRegistry(
  _memory?: () => MemoryStore,
  _scopes?: () => ScopeStore,
  database?: () => DatabaseSync,
  defaultsOnly = false,
  attachmentsDir?: string,
): CapabilityRegistry {
  const registry = createAloRegistry(database?.(), defaultsOnly, attachmentsDir);
  const runner = getVisualRunner();
  return runner ? restrictVisualRunnerRegistry(registry, runner) : registry;
}
export function registryForDatabase(
  database: DatabaseSync,
  defaultsOnly = false,
  attachmentsDir?: string,
): CapabilityRegistry {
  return createProductionRegistry(undefined, undefined, () => database, defaultsOnly, attachmentsDir);
}

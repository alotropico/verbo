import type { DatabaseSync } from "node:sqlite";
import { createScopeStore } from "../db/scopes";
import { aloClient, createRoutingInventory } from "../alo/local";

export {
  createRoutingInventory,
  invalidateRoutingInventories,
  isSemanticVaultAlias,
  matchScopes,
  resolveVaultTarget,
  selectVault,
} from "../alo/local";
export type { FolderCard, RoutingInventory } from "../alo/local";

const inventories = new WeakMap<
  DatabaseSync,
  {
    api: ReturnType<typeof aloClient>;
    inventory: ReturnType<typeof createRoutingInventory>;
  }
>();

export function routingInventoryForDatabase(database: DatabaseSync): ReturnType<typeof createRoutingInventory> {
  const api = aloClient();
  const cached = inventories.get(database);
  if (cached?.api === api) return cached.inventory;
  const scopes = createScopeStore(database);
  const inventory = api.createRoutingInventory({ scopes: scopes.list, generation: scopes.generation });
  inventories.set(database, { api, inventory });
  return inventory;
}

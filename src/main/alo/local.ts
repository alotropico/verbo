import { createRequire } from "node:module";
import { globalAlo } from "./global-runtime.mjs";

// Type-only at build time. Electron loads the public module from the same
// global release as the bridge. Never resolve it relative to a project or vault.
type Client = typeof import("../../../../alo/src/client");
export type { FolderCard, RoutingInventory } from "../../../../alo/src/client";

let active: { entry: string; api: Client } | undefined;
let currentTurn: Client | undefined;
export function aloClient(): Client {
  if (currentTurn) return currentTurn;
  const { entry } = globalAlo();
  if (active?.entry !== entry) {
    try {
      const api = createRequire(entry)("../client.js") as Client;
      if (api.clientVersion !== 1) throw new Error("Unsupported client version.");
      active = { entry, api };
    } catch (cause) {
      throw new Error("Install a compatible global Alo release with client API v1 and restart Verbo.", { cause });
    }
  }
  // A directory scan may call several checks per item. Resolve the global
  // junction just once for a synchronous batch, then allow release changes.
  currentTurn = active.api;
  queueMicrotask(() => {
    currentTurn = undefined;
  });
  return active.api;
}

type Method = { [K in keyof Client]: Client[K] extends (...args: never[]) => unknown ? K : never }[keyof Client];
function method<K extends Method>(key: K): Client[K] {
  return ((...args: unknown[]) => Reflect.apply(aloClient()[key], undefined, args)) as Client[K];
}

export const aliasFromFolderName = method("aliasFromFolderName");
export const isProtectedLocation = method("isProtectedLocation");
export const resolveFileReference = method("resolveFileReference");
export const describeExistingPath = method("describeExistingPath");
export const isFinalPathInside = method("isFinalPathInside");
export const naivePrefixContains = method("naivePrefixContains");
export const resolveContainedPath = method("resolveContainedPath");
export const windowsFileFlags = method("windowsFileFlags");
export const readImageMeta = method("readImageMeta");
export const extractPdfText = method("extractPdfText");
export const createRoutingInventory = method("createRoutingInventory");
export const invalidateRoutingInventories = method("invalidateRoutingInventories");
export const isSemanticVaultAlias = method("isSemanticVaultAlias");
export const matchScopes = method("matchScopes");
export const resolveVaultTarget = method("resolveVaultTarget");
export const selectVault = method("selectVault");

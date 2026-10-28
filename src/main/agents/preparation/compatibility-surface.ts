import type { CapabilityRegistry } from "../../capabilities/registry";
import { COMPATIBILITY_READ_ACTIONS, type CompatibilityCatalog } from "./contracts";

export type CompatibilitySurface = {
  allowed: readonly string[];
  denied: ReadonlyArray<{ id: string; reason: string }>;
};

/**
 * Compatibility is plain chat plus data reads. An allowlisted id is granted only when the active
 * catalog proves a read effect, a handler (non-process, non-launch, non-composite) execution and
 * no approval path. `kind: read` alone is insufficient: `ags.check` is a read-kind process command.
 * Missing or inconsistent metadata fails closed.
 */
export function validateCompatibilityActions(catalog: CompatibilityCatalog | undefined): CompatibilitySurface {
  if (!catalog) {
    return { allowed: [], denied: COMPATIBILITY_READ_ACTIONS.map((id) => ({ id, reason: "catalog metadata unavailable" })) };
  }
  const allowed: string[] = [];
  const denied: Array<{ id: string; reason: string }> = [];
  for (const id of COMPATIBILITY_READ_ACTIONS) {
    const metadata = catalog.metadata.find((entry) => entry.id === id);
    const entry = catalog.entries.find((candidate) => candidate.id === id);
    const reason = !metadata
      ? "missing command metadata"
      : !entry
        ? "missing catalog entry"
        : metadata.effect !== "read"
          ? `effect is ${metadata.effect}`
          : metadata.execution.type !== "handler"
            ? `execution is ${metadata.execution.type}`
            : entry.kind !== "read"
              ? `kind is ${entry.kind ?? "unknown"}`
              : entry.approval !== "none"
                ? `approval is ${entry.approval ?? "unknown"}`
                : undefined;
    if (reason) denied.push({ id, reason });
    else allowed.push(id);
  }
  return { allowed, denied };
}

/** Reads the active catalog facts from the owner registry; any failure yields no catalog (fail closed). */
export function readCompatibilityCatalog(registry: Pick<CapabilityRegistry, "metadata" | "describe">): CompatibilityCatalog | undefined {
  try {
    const metadata = registry.metadata?.();
    if (!metadata?.length) return undefined;
    const entries: CompatibilityCatalog["entries"][number][] = [];
    for (let index = 0; index < COMPATIBILITY_READ_ACTIONS.length; index += 8) {
      const ids = COMPATIBILITY_READ_ACTIONS.slice(index, index + 8);
      for (const entry of registry.describe([...ids]).entries) entries.push(entry);
    }
    return { metadata, entries };
  } catch {
    return undefined;
  }
}

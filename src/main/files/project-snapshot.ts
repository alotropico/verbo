import { z } from "zod";
import { aloCall } from "../alo/client";
import { acquireProjectSnapshot, type OwnerRead, type ProjectSnapshot } from "../agents/preparation/project-projector";
import type { FileScopeRecord } from "../../shared/files";

const ownerSnapshotSchema = z.object({
  scopes: z.array(z.unknown()),
  generation: z.number().int().nonnegative(),
  projects: z.array(z.object({ id: z.string(), alias: z.string(), path: z.string() }).passthrough()),
});

/**
 * Request-scoped read of the owner state routing depends on. Alo returns scopes, their generation and
 * registered projects from one read transaction; nothing is inferred from folder names and nothing is
 * cached across requests.
 */
export async function readOwnerProjectSnapshot(signal?: AbortSignal): Promise<ProjectSnapshot> {
  return acquireProjectSnapshot(async (): Promise<OwnerRead> => {
    const parsed = ownerSnapshotSchema.parse(
      await aloCall({ method: "routing.snapshot", context: { actor: "ui", threadId: "routing-snapshot" } }, signal),
    );
    return {
      scopes: parsed.scopes as FileScopeRecord[],
      generation: parsed.generation,
      projects: parsed.projects.map(({ id, alias, path }) => ({ id, alias, path })),
      atomic: true,
    };
  });
}

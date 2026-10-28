import { z } from "zod";
import { globalDecisionSchema } from "../decision";
import type { RoutingPreparationRequest } from "./contracts";

/** Inference may copy a supplied routing identity; it cannot invent another registration. */
export function routingOutputSchema(
  input: Pick<RoutingPreparationRequest, "inventory" | "projects">,
): z.ZodType<z.infer<typeof globalDecisionSchema>> {
  const hints = [
    ...new Set([
      ...input.inventory.folders.flatMap((folder) => [folder.id, ...folder.aliases]),
      ...(input.projects?.candidates.flatMap((project) => [project.id, project.alias, ...project.aliases]) ?? []),
    ]),
  ].filter((hint) => hint.length > 0 && hint.length <= 200);
  const [newDecision, resume, disposition, clarify] = globalDecisionSchema.options;
  const selected = hints.length
    ? newDecision.extend({ targetHint: z.enum(hints as [string, ...string[]]).optional() })
    : newDecision.omit({ targetHint: true });
  return z.discriminatedUnion("kind", [selected, resume, disposition, clarify]);
}

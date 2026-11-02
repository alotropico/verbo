import { z } from "zod";
import { globalDecisionSchema } from "../decision";
import type { RoutingPreparationRequest } from "./contracts";

const SEMANTIC_ROUTING_HINTS = [
  "obsidian",
  "Obsidian",
  "my obsidian",
  "my Obsidian",
  "vault",
  "my vault",
  "obsidian vault",
  "my obsidian vault",
  "my Obsidian vault",
  "my notes",
  "notes vault",
  "my project",
  "current project",
  "default folder",
] as const;

/** Inference may copy a supplied routing identity; it cannot invent another registration. */
export function routingOutputSchema(
  input: Pick<RoutingPreparationRequest, "inventory" | "projects">,
): z.ZodType<z.infer<typeof globalDecisionSchema>> {
  const hasVault = input.inventory.folders.some((folder) => folder.kind === "obsidian");
  const hasFolderOrProject =
    input.inventory.folders.length > 0 || (input.projects?.candidates.length ?? 0) > 0;
  const hints = [
    ...new Set([
      ...input.inventory.folders.flatMap((folder) => [folder.id, ...folder.aliases]),
      ...(input.projects?.candidates.flatMap((project) => [project.id, project.alias, ...project.aliases]) ?? []),
      ...(hasVault || hasFolderOrProject ? SEMANTIC_ROUTING_HINTS : []),
    ]),
  ].filter((hint) => hint.length > 0 && hint.length <= 200);
  const [newDecision, resume, disposition, clarify] = globalDecisionSchema.options;
  const selected = hints.length
    ? newDecision.extend({ targetHint: z.enum(hints as [string, ...string[]]).optional() })
    : newDecision.omit({ targetHint: true });
  return z.discriminatedUnion("kind", [selected, resume, disposition, clarify]);
}

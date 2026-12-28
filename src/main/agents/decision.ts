import { z } from "zod";
import { workflowIdSchema } from "../../shared/workflows";
import { PrelimitStop } from "../runtime/prelimit";

export const intentHintsSchema = z
  .object({
    kind: z.enum(["answer", "retrieve", "act", "discover", "write", "read", "edit", "move", "rename", "delete"]).optional(),
    target: z.enum(["auto", "command", "note", "file", "project", "code", "web", "obsidian", "none"]).optional(),
    scope: z.string().max(200).optional(),
    action: z.string().max(128).optional(),
    keywords: z.array(z.string().max(100)).max(10).optional(),
    contentKind: z.enum(["documents", "rich-documents", "code", "data", "literal", "draft"]).optional(),
  })
  .strict();

export type IntentHints = z.infer<typeof intentHintsSchema>;

export const globalDecisionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("new"),
      workflowId: workflowIdSchema,
      workflowVersion: z.number().int().positive().optional(),
      targetHint: z.string().max(200).optional(),
      /** Host-bound registration for local source lookup, separate from its enclosing scope. */
      projectId: z.string().max(200).optional(),
      hints: intentHintsSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("resume"),
      executionId: z.string().uuid(),
      expectedRevision: z.number().int().nonnegative(),
      answer: z.union([z.boolean(), z.string().max(8000)]).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["suspend", "cancel"]),
      executionId: z.string().uuid(),
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("clarify"),
      question: z.string().min(1).max(2000),
    })
    .strict(),
]);
export type GlobalDecision = z.infer<typeof globalDecisionSchema>;

export { GLOBAL_DECISION_INSTRUCTIONS } from "./text/decision";

/** One initial sample and at most one correction, both charged to the shared turn budget. */
export async function constrainedDecision<T>(input: {
  schema: z.ZodType<T>;
  invoke: (correction?: string) => Promise<unknown>;
}): Promise<{ value: T; corrections: number }> {
  let last = "Invalid decision output.";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = await input.invoke(attempt ? `Correct the decision contract only. ${last.slice(0, 500)}` : undefined);
      return { value: input.schema.parse(raw), corrections: attempt };
    } catch (error) {
      if (error instanceof PrelimitStop || (error instanceof Error && "code" in error && error.code === "grok_recovery_failed")) throw error;
      last = error instanceof Error ? error.message : "Invalid decision output.";
    }
  }
  throw new Error(`Decision could not be classified after one correction: ${last.slice(0, 500)}`);
}

export function localDecisionSchema(
  choices: readonly (string | boolean)[],
): z.ZodType<{ kind: "selected"; value: string | boolean } | { kind: "cannot_classify"; question: string }> {
  return z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("selected"),
        value: z.union(choices.map((value) => z.literal(value))),
      })
      .strict(),
    z
      .object({
        kind: z.literal("cannot_classify"),
        question: z.string().min(1).max(2000),
      })
      .strict(),
  ]);
}

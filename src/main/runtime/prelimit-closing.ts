import { createHash } from "node:crypto";
import { z } from "zod";
import type { VerifiedOutcome } from "../../shared/workflows";
import { deterministicPresentation } from "./workflow-outcome";

export const closingSelectionSchema = z
  .object({
    version: z.literal(1),
    snapshotId: z.string().min(1).max(64),
    paragraphs: z.array(z.object({ factId: z.string().max(32), wordingId: z.enum(["direct", "recorded"]) }).strict()).max(10),
  })
  .strict();
export type ClosingSelection = z.infer<typeof closingSelectionSchema>;
export type ClosingTask = {
  snapshotId: string;
  cue: string;
  status: VerifiedOutcome["status"];
  scope: { workflowId: string; originalPurpose?: string };
  facts: { factId: string; variants: { direct: string; recorded: string } }[];
};

/** A finite prose menu, never an arbitrary prose/factual verifier. All findings are mandatory. */
export function closingTask(outcome: VerifiedOutcome, originalPurpose?: string): ClosingTask | undefined {
  if (!outcome.findings.length || outcome.findings.length > 10 || outcome.question) return;
  const task: ClosingTask = {
    snapshotId: createHash("sha256").update(JSON.stringify(outcome)).digest("hex"),
    cue: "The execution allowance is nearly exhausted. No further work or tools are permitted. Choose one supplied wording for every fact. Overall task completion has not been established. Status, failures and uncertainty will be added by the backend.",
    status: outcome.status,
    scope: { workflowId: outcome.workflowId, ...(originalPurpose ? { originalPurpose: originalPurpose.slice(0, 2000) } : {}) },
    facts: outcome.findings.map((finding, index) => ({
      factId: `fact-${index}`,
      variants: { direct: finding, recorded: `Recorded result: ${finding}` },
    })),
  };
  return JSON.stringify(task).length <= 6000 ? task : undefined;
}

export function validateClosingSelection(outcome: VerifiedOutcome, candidate: unknown): string | undefined {
  const menu = closingTask(outcome);
  const parsed = closingSelectionSchema.safeParse(candidate);
  if (!menu || !parsed.success || parsed.data.snapshotId !== menu.snapshotId || parsed.data.paragraphs.length !== menu.facts.length) return;
  const seen = new Set<string>();
  const findings: string[] = [];
  for (const paragraph of parsed.data.paragraphs) {
    const fact = menu.facts.find((item) => item.factId === paragraph.factId);
    if (!fact || seen.has(fact.factId)) return;
    seen.add(fact.factId);
    findings.push(fact.variants[paragraph.wordingId]);
  }
  return deterministicPresentation({ ...outcome, findings });
}

import { z } from "zod";

export const savedNotePolicySchema = z
  .object({
    vaultId: z.string().uuid(),
    folder: z.string().max(1000),
    template: z.string().max(1000).default("auto"),
  })
  .strict();
export const resolvedNotePolicySchema = z
  .object({
    vaultId: z.string(),
    vault: z.string(),
    folder: z.string(),
    templateId: z.string(),
    templateHash: z.string().length(64),
    template: z.string().max(8000),
    origin: z.enum(["explicit", "saved", "vault-native"]),
  })
  .strict();
export type ResolvedNotePolicy = z.infer<typeof resolvedNotePolicySchema>;
export const notePolicyResolutionSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), policy: resolvedNotePolicySchema }),
  z.object({ ok: z.literal(false), code: z.string(), question: z.string() }),
]);
export type NotePolicyResolution = z.infer<typeof notePolicyResolutionSchema>;

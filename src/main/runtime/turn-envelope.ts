import { z } from "zod";

/** Backend-owned admission identity, retained before work so interruption can be projected safely. */
export const turnEnvelopeSchema = z
  .object({
    turnId: z.string(),
    threadId: z.string(),
    branchAnchor: z.string().optional(),
    userMessageId: z.string(),
    assistantMessageId: z.string(),
    queueItemId: z.string().optional(),
    source: z.enum(["typed", "voice"]),
    admission: z.enum(["immediate", "promoted", "resume"]),
    text: z.string(),
    attachmentIds: z.array(z.string()),
    headAtAdmission: z.string().nullable().optional(),
    userSentAt: z.number().optional(),
    workStartedAt: z.number().optional(),
    assistantPublishedAt: z.number().optional(),
  })
  .strict();

export type TurnEnvelope = z.infer<typeof turnEnvelopeSchema>;

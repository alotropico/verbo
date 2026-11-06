import { z } from "zod";

export const configuredProcessSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    executable: z.string().min(1).max(1024),
    argv: z.array(z.string().max(1024)).min(1).max(24),
  })
  .strict();
export const projectProcessBindingSchema = z
  .object({
    baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/u),
    instanceId: z.string().uuid(),
    tokenPath: z.string().min(1).max(1024),
  })
  .strict();
export type ProjectProcessBinding = z.infer<typeof projectProcessBindingSchema>;
export const processRequestSchema = z
  .object({
    phase: z.enum(["prepare", "execute"]),
    project: z.object({ id: z.string(), path: z.string(), alias: z.string() }).strict(),
    configured: z.array(configuredProcessSchema).max(16),
    action: z.enum(["start", "stop", "status", "list"]),
    script: z.string().max(64).optional(),
    handleId: z.string().uuid().optional(),
    threadId: z.string().min(1).max(128),
    receiptId: z.string().min(1).max(128),
    snapshot: z.string().length(64).optional(),
  })
  .strict();
export type ProjectProcessRequest = z.infer<typeof processRequestSchema>;

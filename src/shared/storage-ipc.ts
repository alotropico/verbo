import { DEFAULT_ROLE_PROMPTS } from "./role-prompts";
import { z } from "zod";
import { IPC_CHANNELS } from "./ipc-channels";
import { persistedThreadIdSchema } from "./thread-identity";

export { IPC_CHANNELS };

export const threadIdSchema = persistedThreadIdSchema;
export const titleSchema = z.string().min(1).max(200);

export const inferenceRoleSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    agentId: z.enum(["decision", "conversational", "writer", "commander"]),
    think: z.boolean(),
    temperature: z.number().min(0).max(2),
    numCtx: z.number().int().min(512).max(131072),
  })
  .strict();

export const rolePromptsSchema = z
  .object(Object.fromEntries(Object.keys(DEFAULT_ROLE_PROMPTS).map((id) => [id, z.string().max(24000).optional()])))
  .strict();

export const chatSettingsSchema = z.object({
  model: z.string().min(1).max(128),
  think: z.boolean(),
  temperature: z.number().min(0).max(2),
  numCtx: z.number().int().min(512).max(131072),
  keepAlive: z.string().min(1).max(32),
  solCoding: z.boolean().optional(),
  grokFallback: z.boolean().optional(),
  generateChatImages: z.boolean().optional(),
  rolePrompts: rolePromptsSchema.optional(),
  roles: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,79}$/u), inferenceRoleSchema)
    .refine((roles) => Object.keys(roles).length <= 64, "At most 64 roles are supported")
    .optional(),
});

export const remoteThreadMetadataSchema = z.object({
  status: z.enum(["regular", "archived"]),
  remoteId: z.string(),
  externalId: z.string().optional(),
  title: z.string().optional(),
  lastMessageAt: z.number().int().nonnegative().optional(),
  messageCount: z.number().int().nonnegative().optional(),
  replyStatus: z.enum(["success", "warning", "error"]).optional(),
  fallbackFamily: z.string().max(32).optional(),
});

export type ThreadMiniature = { src: string | null; generating: boolean; paletteIndex: number };

export type RemoteThreadMetadata = z.infer<typeof remoteThreadMetadataSchema>;

export const messageAppendSchema = z.object({
  threadId: threadIdSchema,
  parentId: z.string().optional(),
  message: z.unknown(),
});

export const welcomeLineSchema = z.object({
  verb: z.string().trim().min(1).max(40),
  modifier: z.string().trim().min(1).max(80),
});

export type WelcomeLineRequest = z.infer<typeof welcomeLineSchema>;

export const generateTitleSchema = z.object({
  threadId: threadIdSchema,
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(8000),
      }),
    )
    .max(6),
});

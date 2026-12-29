import { z } from "zod";
import { notePathSchema } from "../../shared/obsidian";
import { aloCall } from "./client";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const field = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/u);
const content = z.string().min(1).max(24000);
const name = z.string().min(1).max(2000);
const note = { vault: z.string().min(1), path: notePathSchema, contentRef: z.string().uuid() };
const command = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("obsidian.create"), args: z.strictObject(note) }),
  z.strictObject({ name: z.literal("obsidian.edit"), args: z.strictObject({ ...note, revision: digest }) }),
  z.strictObject({
    name: z.literal("files.create"),
    args: z.strictObject({
      path: z.string().min(1),
      kind: z.literal("file"),
      content,
      format: z.literal("markdown"),
      createMissingDirs: z.literal(true),
    }),
  }),
]);
export type EntityCommand = z.infer<typeof command>;
const reply = z.discriminatedUnion("status", [
  z.object({ status: z.literal("matched"), digest, typed: z.boolean() }),
  z.object({ status: z.literal("checked"), digest, command: command.optional() }),
  z.object({ status: z.literal("variant"), digest, type: field, name, choices: z.array(field).min(1).max(30) }),
  z.object({ status: z.literal("field"), digest, field, name }),
  z.object({
    status: z.literal("create"),
    digest,
    path: notePathSchema,
    folder: z.string().max(1000),
    content,
    createParents: z.boolean(),
  }),
  z.object({ status: z.literal("edit"), digest, path: notePathSchema, content, revision: digest }),
  z.object({ status: z.literal("results"), partial: z.boolean(), items: z.array(z.object({ name, path: notePathSchema })).max(512) }),
  z.object({ status: z.literal("ambiguous"), partial: z.boolean() }),
  z.object({ status: z.enum(["absent", "unknown", "changed", "denied", "destination", "invalid", "policy"]) }),
]);

type Request = {
  root: string;
  action: "match" | "find" | "list" | "create" | "edit" | "check";
  candidates?: { kind?: string; name?: string; note?: string }[];
  variant?: string;
  fields?: Record<string, string>;
  change?: { mode: "append" | "replace"; text: string };
  expected?: string;
  draft?: { path: string; contentRef: string } & ({ revision: string } | { createParents: boolean; content?: string });
};

// The bridge only returns results or a proposed mutation. The normal workflow
// owns the subsequent approved, recorded write and its revision precondition.
export async function aloEntities(args: Request, threadId: string, signal: AbortSignal): Promise<z.infer<typeof reply>> {
  const response = await aloCall(
    { method: "entities.resolve", args: { ...args, destination: "obsidian" }, context: { actor: "ui", threadId } },
    signal,
  );
  return reply.parse(response);
}

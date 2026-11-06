import { parse } from "yaml";
import { z } from "zod";

const metadataSchema = z
  .object({
    provider: z.literal("github"),
    owner: z.literal("alotropico"),
    repo: z.literal("verbo"),
    publisherName: z.union([z.string().trim().min(1).max(500), z.array(z.string().trim().min(1).max(500)).min(1).max(8)]),
    verifyUpdateCodeSignature: z.literal(true).optional(),
  })
  .passthrough();

export function updateUnavailableReason(input: {
  platform: NodeJS.Platform;
  packaged: boolean;
  isolated: boolean;
  portable: boolean;
  installed: boolean;
  metadata?: string;
}): string | undefined {
  if (input.isolated || !input.packaged || input.platform !== "win32")
    return "In-app updates are available in installed Windows builds. Use release downloads for this build.";
  if (input.portable) return "Portable builds are updated by replacing them with a new release download.";
  if (!input.installed) return "Install the Windows setup build to enable in-app updates.";
  try {
    if (!input.metadata || input.metadata.length > 32768 || !metadataSchema.safeParse(parse(input.metadata, { maxAliasCount: 0 })).success)
      return "This build has no verified update publisher configured. Use release downloads.";
  } catch {
    return "This build’s update configuration could not be verified. Use release downloads.";
  }
  return;
}

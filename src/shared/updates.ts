import { z } from "zod";

export const RELEASE_DOWNLOADS_URL = "https://github.com/alotropico/verbo/releases";
export const updateActionSchema = z.enum(["check", "download", "install"]);
export type UpdateAction = z.infer<typeof updateActionSchema>;
export enum UpdatePhase {
  Unavailable = "unavailable",
  Idle = "idle",
  Checking = "checking",
  Available = "available",
  Downloading = "downloading",
  Ready = "ready",
  Installing = "installing",
  Error = "error",
}
export const updateSnapshotSchema = z
  .object({
    phase: z.enum(UpdatePhase),
    version: z.string().min(1).max(128),
    availableVersion: z.string().min(1).max(128).optional(),
    checkedAt: z.iso.datetime().optional(),
    progress: z.number().min(0).max(100).optional(),
    message: z.string().max(1000),
    canCheck: z.boolean(),
    canDownload: z.boolean(),
    canInstall: z.boolean(),
  })
  .strict();
export type UpdateSnapshot = z.infer<typeof updateSnapshotSchema>;

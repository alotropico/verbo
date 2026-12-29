import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ATTACHMENT_LIMITS } from "../../shared/attachments";
import { readImageMeta } from "../alo/local";
import { aloRuntime } from "./runtime";

const run = promisify(execFile);

// Only a verified, thread-owned upload reaches this boundary. Neither a user
// filename nor a model-supplied path is ever passed to Alo.
export async function rotateUpload(bytes: Buffer, degrees: number, signal: AbortSignal): Promise<{ name: string; bytes: Buffer; mediaType: string }> {
  const meta = readImageMeta(bytes);
  if (!meta || !["png", "jpeg", "webp"].includes(meta.format) ||
      meta.width * meta.height > 16_000_000 || bytes.length > ATTACHMENT_LIMITS.maxFileBytes)
    throw new Error("Use a PNG, JPEG or WebP image up to 16 megapixels.");
  if (!Number.isFinite(degrees) || Math.abs(degrees) > 360 || degrees % 360 === 0)
    throw new Error("Choose a rotation smaller than a full turn.");
  signal.throwIfAborted();
  const { node, entry, profile } = aloRuntime();
  const dir = await mkdtemp(join(tmpdir(), "verbo-rotate-"));
  try {
    const source = join(dir, "input." + meta.format);
    const destination = join(dir, "rotated." + meta.format);
    await writeFile(source, bytes, { flag: "wx" });
    const { stdout } = await run(node, [
      entry, "media", "rotate", source, String(degrees), "--output", destination,
      "--original", "keep", "--yes", "--json", "--profile", profile,
    ], { windowsHide: true, shell: false, timeout: 120_000, maxBuffer: 65536, signal, encoding: "utf8" });
    const report = JSON.parse(stdout);
    if (report.action !== "media.rotate" || report.status !== "success" || report.dryRun !== false ||
        report.original?.status !== "kept" || report.destination !== destination || report.degrees !== degrees ||
        report.source !== source || report.kind !== "image")
      throw new Error("Unexpected Alo rotation report.");
    if ((await stat(destination)).size > ATTACHMENT_LIMITS.maxPreviewBytes)
      throw new Error("The rotated copy is too large to preview.");
    const output = await readFile(destination);
    const rotated = readImageMeta(output);
    if (!rotated || rotated.format !== meta.format) throw new Error("Invalid rotated image.");
    signal.throwIfAborted();
    return { name: "rotated." + meta.format, bytes: output, mediaType: "image/" + meta.format };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

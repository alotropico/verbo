import { execFile } from "node:child_process";
import { z } from "zod";
import { miniaturePair } from "../../shared/miniature-palette";
import { acquireImageSlot } from "../platform/image-slot";
import { ownProcessTree } from "../platform/process-tree";
import { aloRuntime } from "./runtime";

// Give abstract task titles a concrete outline. Keep other subjects in their original language.
function miniatureSubject(title: string): string {
  if (!/[\p{L}\p{N}]/u.test(title)) return "speech bubble";
  if (/\b(folders?|director(?:y|ies))\b/i.test(title)) return "file folder";
  if (/\b(fix|fixing|repair|debug|bug)\b/i.test(title)) return "wrench";
  if (/\b(updates?|upgrade|sync)\b/i.test(title)) return "circular arrow";
  if (/\b(notes?|writing|draft|edit)\b/i.test(title)) return "pencil";
  if (/\b(quantum|physics|heisenberg)\b/i.test(title)) return "atom";
  return title.trim().slice(0, 60);
}

export function miniaturePrompt(title: string, paletteIndex: number): { prompt: string; negative_prompt: string } {
  const [ink, paper] = miniaturePair(paletteIndex);
  const subject = miniatureSubject(title);
  // Short logo prompts give the local model a clearer focal point at sidebar size.
  return {
    prompt: `A simple logo of a ${ink} ${subject} on a plain ${paper} background. Flat two-color design, one big bold silhouette, centered with a clear margin.`,
    negative_prompt: "text, watermark, pattern, gradients, fine details, cropped edges",
  };
}

// Alo renders at 512px. Keep the uncropped original for the preview dialog.
const size = 512;
const resultSchema = z.object({
  ok: z.literal(true),
  mime_type: z.literal("image/png"),
  width: z.literal(size),
  height: z.literal(size),
  png_base64: z.base64().max(1200 * 1024),
});

export async function generateMiniaturePng(title: string, paletteIndex: number, signal: AbortSignal): Promise<Buffer> {
  const release = await acquireImageSlot(signal);
  try {
    signal.throwIfAborted();
    return await runWorker(title, paletteIndex, signal);
  } finally {
    release();
  }
}

/** Send the title over stdin so it cannot become a CLI flag or appear in a process listing.
 * Closing stdin after one image releases the model before the next job. */
async function runWorker(title: string, paletteIndex: number, signal: AbortSignal): Promise<Buffer> {
  const { node, entry, profile } = aloRuntime();
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      node,
      [entry, "image-generation", "serve", "--device", "cpu", "--profile", profile],
      {
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          CUDA_VISIBLE_DEVICES: "-1",
          OMP_THREAD_LIMIT: "2",
          OMP_WAIT_POLICY: "PASSIVE",
          MKL_NUM_THREADS: "2",
          OPENBLAS_NUM_THREADS: "2",
        },
        timeout: 15 * 60_000,
        maxBuffer: 1280 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) reject(new Error("Alo image generation failed."));
        else resolve(stdout);
      },
    );
    if (!child.pid) return;
    try {
      const stopTree = ownProcessTree(child.pid, 15);
      // Abort through the job so execFile settles only after the child closes.
      const stop = (): void => {
        stopTree();
        child.kill();
      };
      signal.addEventListener("abort", stop, { once: true });
      child.once("exit", stopTree);
      child.once("close", () => {
        signal.removeEventListener("abort", stop);
        stopTree();
      });
    } catch (error) {
      child.kill();
      reject(error);
      return;
    }
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(
      JSON.stringify({
        cmd: "generate",
        ...miniaturePrompt(title, paletteIndex),
        steps: 4,
        resolution: `${size}x${size}`,
      }) + "\n",
    );
  });
  const result = resultSchema.parse(JSON.parse(output));
  const png = Buffer.from(result.png_base64, "base64");
  if (
    !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    !png.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex")) ||
    png.readUInt32BE(16) !== size ||
    png.readUInt32BE(20) !== size
  )
    throw new Error("Invalid miniature PNG.");
  return png;
}

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parseDn } from "builder-util-runtime";
import { z } from "zod";

const signatureSchema = z.object({ status: z.literal(0), type: z.literal(1), path: z.string(), subject: z.string().min(1) });
const SIGNATURE_COMMAND =
  "$ErrorActionPreference='Stop'; $signature=Get-AuthenticodeSignature -LiteralPath $env:VERBO_UPDATE_VERIFY_FILE; [pscustomobject]@{status=[int]$signature.Status; type=[int]$signature.SignatureType; path=$signature.Path; subject=$signature.SignerCertificate.Subject} | ConvertTo-Json -Compress";

export function readUpdateSignature(path: string): Promise<unknown> {
  const windowsRoot = process.env.SystemRoot ?? "C:\\Windows";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  env.PSModulePath = join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  env.VERBO_UPDATE_VERIFY_FILE = path;
  return new Promise((resolve, reject) => {
    execFile(
      join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", SIGNATURE_COMMAND],
      { windowsHide: true, shell: false, timeout: 20_000, maxBuffer: 32768, encoding: "utf8", env },
      (error, stdout, stderr) => {
        if (error || stderr.trim()) {
          reject(error ?? new Error("Signature verification failed."));
          return;
        }
        try {
          resolve(JSON.parse(stdout.replace(/^\uFEFF/u, "")));
        } catch (cause) {
          reject(cause);
        }
      },
    );
  });
}

/** The updater's older fallback may accept unavailable PowerShell; this verifier always rejects it. */
export async function verifyUpdateSignature(publishers: string[], path: string, read = readUpdateSignature): Promise<string | null> {
  try {
    const signature = signatureSchema.parse(await read(path));
    if (realpathSync(signature.path).toLowerCase() !== realpathSync(path).toLowerCase())
      return "Signature path does not match the downloaded update.";
    const subject = parseDn(signature.subject);
    const matched = publishers.some((publisher) => {
      const expected = parseDn(publisher);
      return expected.size ? [...expected].every(([key, value]) => subject.get(key) === value) : subject.get("CN") === publisher;
    });
    return matched ? null : "The update publisher does not match this application.";
  } catch {
    return "The update's embedded Authenticode signature could not be verified.";
  }
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { aloClient, extractPdfText, readImageMeta } from "./local";

it("uses the global readers on uploaded bytes", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000003", "hex");
  expect(readImageMeta(png)).toEqual({ format: "png", width: 2, height: 3 });
  const pdf = Buffer.from(
    [
      "%PDF-1.4",
      "1 0 obj",
      "<< /Type /Catalog /Pages 2 0 R >>",
      "endobj",
      "2 0 obj",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "endobj",
      "3 0 obj",
      "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
      "endobj",
      "4 0 obj",
      "<< /Length 18 >>",
      "stream",
      "BT (Sample) Tj ET",
      "endstream",
      "endobj",
      "%%EOF",
    ].join("\n"),
  );
  expect(extractPdfText(pdf, { page: 1, pageCount: 1 })).toMatchObject({ ok: true, pages: [{ text: "Sample" }] });
  expect(extractPdfText(Buffer.from("%PDF-1.4 /Encrypt"), { page: 1, pageCount: 1 })).toMatchObject({ ok: false, code: "encrypted" });
});

it("follows a new global client release and fails closed on an incompatible one", async () => {
  const root = mkdtempSync(join(tmpdir(), "alo-client-switch-"));
  try {
    for (const label of ["first", "next", "broken"]) {
      const prefix = join(root, label);
      const pkg = join(prefix, "node_modules/alo");
      mkdirSync(join(pkg, "dist/cli"), { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "alo", bin: "dist/cli/main.js" }));
      writeFileSync(join(pkg, "dist/cli/main.js"), "");
      writeFileSync(join(pkg, "dist/client.js"), "module.exports=" + JSON.stringify({ clientVersion: label === "broken" ? 0 : 1, label }));
      vi.stubEnv("npm_config_prefix", prefix);
      await Promise.resolve();
      if (label === "broken") expect(aloClient).toThrow(/compatible global Alo/);
      else expect(aloClient()).toMatchObject({ label });
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

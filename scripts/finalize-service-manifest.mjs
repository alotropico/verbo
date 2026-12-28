import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyServiceBundle } from "./service-bundle.mjs";

export default async function finalizeServiceManifest(context) {
  if (context.electronPlatformName !== "win32") return;

  // beforePack verifies the complete source bundle. Preserve its hashes for every shipped file.
  const bundle = join(context.appOutDir, "resources", "services");
  const path = join(bundle, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  for (const name of Object.keys(manifest.files)) {
    if (/\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|css|min)\.map$|\.d\.(?:ts|mts|cts)$/u.test(name)) {
      delete manifest.files[name];
    }
  }
  // Replace the staged copy even when the packager hard-links its resources.
  const staged = path + ".tmp";
  await writeFile(staged, JSON.stringify(manifest, null, 2), { flag: "wx" });
  await rename(staged, path);
  verifyServiceBundle({ root: context.packager.projectDir, bundle });
}

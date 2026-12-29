import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

let verifiedEntry;

// Resolve the global installation directly. Never execute a command shim, use
// the working directory, or launch an npm subprocess while handling a request.
export function globalAlo(appData = process.env.APPDATA, env = process.env) {
  const prefix = env.npm_config_prefix || (appData && join(appData, "npm"));
  if (!prefix || !isAbsolute(prefix)) throw new Error("Alo requires an absolute global npm prefix.");
  const node = [env.ProgramFiles && join(env.ProgramFiles, "nodejs"), prefix]
    .filter((dir) => dir && isAbsolute(dir))
    .map((dir) => join(dir, "node.exe"))
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!node) throw new Error("Verbo requires standalone Node.js 24 or newer. Install Node.js and restart Verbo.");

  try {
    // A new target at the global junction changes the worker identity. The
    // bridge retires the previous worker after its current request completes.
    const root = realpathSync.native(join(prefix, "node_modules", "alo"));
    const entry = join(root, "dist", "cli", "main.js");
    if (verifiedEntry !== entry) {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.alo;
      if (manifest.name !== "alo" || bin?.replace(/^\.\//u, "") !== "dist/cli/main.js" || !statSync(entry).isFile())
        throw new Error("Unexpected package.");
      verifiedEntry = entry;
    }
    return { node, entry };
  } catch {
    throw new Error("Verbo requires a global Alo installation. Install or repair Alo in " + prefix + " and restart Verbo.");
  }
}

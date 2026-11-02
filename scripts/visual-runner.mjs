import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAloBundle } from "./alo-bundle.mjs";

const workspace = fileURLToPath(new URL("..", import.meta.url));
if (process.argv.length !== 2) throw new Error("Usage: npm run runner:visual (no scenario files or script arguments).");
verifyAloBundle({ bundle: join(workspace, "resources/alo"), owner: resolve(workspace, "../alo") });
if (!existsSync(join(workspace, "out/main/index.js"))) throw new Error("Build Verbo before launching its visible runner.");
const scratch = join(workspace, ".tmp/scratch");
mkdirSync(scratch, { recursive: true });
const world = mkdtempSync(join(scratch, `${new Date().toISOString().slice(0, 10)}-visible-runner-`));
for (const name of ["user-data", "session-data", "alo-profile", "fixtures", "evidence"]) mkdirSync(join(world, name));
writeFileSync(
  join(world, "runner-world.json"),
  JSON.stringify({ version: 1, kind: "verbo-visible-runner", sessionId: randomUUID(), root: world }, null, 2),
);
// Settings only: no personal chats, memories, roots, permissions or Alo profile are copied.
const settingsFile = join(process.env.APPDATA ?? "", "verbo/settings.json");
const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
writeFileSync(join(world, "user-data/settings.json"), JSON.stringify(settings, null, 2));
const env = {
  ...process.env,
  VERBO_VISIBLE_RUNNER_ROOT: world,
  VERBO_ALO_NODE: join(workspace, "resources/alo/node.exe"),
  VERBO_ALO_ENTRY: join(workspace, "resources/alo/app/node_modules/alo/dist/cli/main.js"),
  VERBO_ALO_PROFILE: join(world, "alo-profile/alo.sqlite"),
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
delete env.VERBO_HIDDEN_TEST_ROOT;
console.log(`Visible runner world: ${world}`);
const child = spawn(join(workspace, "node_modules/electron/dist/electron.exe"), [workspace], {
  cwd: workspace,
  env,
  stdio: "inherit",
  windowsHide: false,
});
child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
process.on("SIGINT", () => child.kill());
process.on("SIGTERM", () => child.kill());

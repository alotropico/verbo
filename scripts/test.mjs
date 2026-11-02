// Give Vitest's module cache and native filesystem fixtures the same physical temp root.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestTemp } from "./test-environment.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const temp = createTestTemp();
const child = spawn(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", ...process.argv.slice(2)], {
  cwd: root,
  env: { ...process.env, TEMP: temp.directory, TMP: temp.directory },
  windowsHide: true,
  shell: false,
  stdio: "inherit",
});
child.on("error", (error) => console.error(`Vitest could not start: ${error.code ?? "unknown"}`));
child.on("close", (code) => {
  try {
    temp.dispose();
    process.exitCode = code ?? 1;
  } catch (error) {
    console.error(`Test temp cleanup failed: ${error.message}`);
    process.exitCode = 1;
  }
});

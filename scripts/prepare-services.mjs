import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SERVICE_BUILDS,
  serviceSourceDigest,
  serviceBundleFiles,
  verifyServiceBundle,
  withinWorkspace,
  pruneServiceBuildCaches,
} from "./service-bundle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Prepare service runtimes on Windows x64.");
const bundle = withinWorkspace(root, join(root, "resources/services"));
try {
  const current = verifyServiceBundle({ root, bundle });
  console.log(`Verified existing service runtimes (${current.builtAt}).`);
  process.exit(0);
} catch {
  /* Explicitly rebuild an absent/stale bundle. */
}
const stage = withinWorkspace(root, join(root, ".tmp/scratch", `${new Date().toISOString().slice(0, 10)}-service-runtime-${randomUUID()}`));
const prepared = withinWorkspace(root, join(stage, "prepared"));
mkdirSync(prepared, { recursive: true });
const manifest = { version: 1, platform: process.platform, arch: process.arch, builtAt: new Date().toISOString(), services: {}, files: {} };
for (const config of SERVICE_BUILDS) {
  const python = join(root, config.folder, ".venv/Scripts/python.exe");
  if (!existsSync(python))
    throw new Error(
      `Create ${config.folder}/.venv and install requirements plus requirements-build.txt before preparing service runtimes.`,
    );
  const probe = spawnSync(
    python,
    [
      "-I",
      "-c",
      "import sys,importlib.metadata as m,json; print(json.dumps({'python':sys.version.split()[0],'pyinstaller':m.version('PyInstaller'),'packages':dict(sorted((d.metadata['Name'],d.version) for d in m.distributions()))}))",
    ],
    { encoding: "utf8", windowsHide: true, shell: false },
  );
  if (probe.status !== 0) throw new Error(`${config.name} build environment is incomplete: ${probe.stderr}`);
  const environment = JSON.parse(probe.stdout);
  if (environment.pyinstaller !== "6.22.3") throw new Error("Install the pinned requirements-build.txt before freezing services.");
  const log = join(stage, `${config.name}-build.log`);
  const args = [
    "-m",
    "PyInstaller",
    "--noconfirm",
    "--onedir",
    "--console",
    "--noupx",
    "--name",
    config.binary,
    "--distpath",
    join(stage, "dist"),
    "--workpath",
    join(stage, "work", config.name),
    "--specpath",
    stage,
    "--paths",
    join(root, config.folder),
    "--collect-all",
    config.module,
    ...config.collect.flatMap((name) => ["--collect-all", name]),
    ...config.metadata.flatMap((name) => ["--recursive-copy-metadata", name]),
    join(root, config.folder, "freeze.py"),
  ];
  console.log(`Freezing ${config.name} with Python ${environment.python}; log ${log}`);
  const result = spawnSync(python, args, { cwd: root, encoding: "utf8", windowsHide: true, shell: false, maxBuffer: 16 * 1024 * 1024 });
  writeFileSync(log, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  if (result.status !== 0) throw new Error(`Freezing ${config.name} failed; inspect ${log}`);
  const source = withinWorkspace(root, join(stage, "dist", config.binary)),
    target = withinWorkspace(root, join(prepared, config.folder));
  renameSync(source, target);
  manifest.services[config.name] = { source: serviceSourceDigest(root, config), environment };
}
mkdirSync(join(prepared, "scripts"));
for (const name of ["voice-supervisor.mjs", "web-supervisor.mjs"])
  copyFileSync(join(root, "scripts", name), join(prepared, "scripts", name));
writeFileSync(
  join(prepared, "RUNTIME-NOTICES.txt"),
  "Local Windows service runtimes built with PyInstaller 6.22.3 and its bootloader exception. Python and package license/metadata files are retained under each _internal tree. SearXNG is AGPL-3.0-or-later (official revision pinned in web-service/requirements.txt). Whisper transcription weights, Piper voices and Piper/espeak binaries are not included: those remain separately supplied assets with their own licenses. Package-internal assets, including faster-whisper's VAD model, remain with their package notices. No runtime installation or model download happens during app startup. Public distribution requires the corresponding source/notices review recorded in docs/release-runtime.md.\n",
);
pruneServiceBuildCaches(prepared);
manifest.files = serviceBundleFiles(prepared);
writeFileSync(join(prepared, "manifest.json"), JSON.stringify(manifest, null, 2));
verifyServiceBundle({ root, bundle: prepared });
mkdirSync(dirname(bundle), { recursive: true });
const previous = withinWorkspace(root, join(stage, "previous-runtime"));
if (existsSync(bundle)) renameSync(bundle, previous);
try {
  renameSync(prepared, bundle);
} catch (error) {
  if (existsSync(previous)) renameSync(previous, bundle);
  throw error;
}
console.log(`Prepared verified voice and web runtimes at ${bundle}. Previous runtime, if any, retained at ${previous}.`);

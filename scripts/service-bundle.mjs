import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const SERVICE_BUILDS = [
  {
    name: "voice",
    folder: "voice-service",
    module: "voice_service",
    binary: "verbo-voice",
    collect: ["uvicorn", "faster_whisper", "ctranslate2", "av", "onnxruntime", "tokenizers"],
    metadata: ["faster-whisper", "fastapi", "uvicorn"],
  },
  {
    name: "web",
    folder: "web-service",
    module: "web_service",
    binary: "verbo-web",
    collect: ["uvicorn", "searx", "curl_cffi", "lxml"],
    metadata: ["searxng", "fastapi", "uvicorn"],
  },
];
export function withinWorkspace(workspace, path) {
  const root = resolve(workspace),
    target = resolve(path),
    child = relative(root, target);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
    throw new Error("Unexpected service runtime operation path.");
  return target;
}
export function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
/** PyInstaller metadata collection can copy source-environment bytecode caches. Only prune owned staging output. */
export function pruneServiceBuildCaches(directory) {
  const root = resolve(directory);
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = withinWorkspace(root, join(path, entry.name));
      if (entry.isSymbolicLink()) throw new Error("Unexpected link in staged service runtime.");
      if (!entry.isDirectory()) continue;
      if (entry.name === "__pycache__") rmSync(full, { recursive: true, force: true });
      else visit(full);
    }
  };
  visit(root);
}
export function serviceSourceDigest(root, config) {
  const hash = createHash("sha256");
  const add = (path) => {
    hash.update(relative(root, path).replaceAll("\\", "/")).update("\0").update(readFileSync(path));
  };
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.name === "__pycache__") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith(".py")) add(path);
    }
  };
  visit(join(root, config.folder, config.module));
  for (const name of ["prepare-services.mjs", "service-bundle.mjs"]) add(join(root, "scripts", name));
  for (const name of ["freeze.py", "requirements.txt", "requirements-build.txt"]) add(join(root, config.folder, name));
  return hash.digest("hex");
}
export function serviceBundleFiles(directory) {
  const files = {};
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(path, entry.name),
        key = relative(directory, full).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) throw new Error(`Service runtime contains a link: ${key}`);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && key !== "manifest.json") {
        if (
          key.split("/").some((part) => [".venv", ".runtime", ".agents", "__pycache__", ".pytest_cache"].includes(part)) ||
          /(?:^|\/)\.env(?:\.|$)|\.sqlite(?:-|$)/u.test(key)
        )
          throw new Error(`Local state entered the service bundle: ${key}`);
        files[key] = fileDigest(full);
      }
    }
  };
  visit(directory);
  return files;
}
export function verifyServiceBundle({ root, bundle = join(root, "resources/services") }) {
  const manifest = JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8"));
  if (manifest.version !== 1 || manifest.platform !== "win32" || manifest.arch !== "x64")
    throw new Error("Unsupported service runtime manifest.");
  for (const config of SERVICE_BUILDS) {
    if (manifest.services?.[config.name]?.source !== serviceSourceDigest(root, config))
      throw new Error(`${config.name} runtime is stale; run npm run services:prepare.`);
    if (!existsSync(join(bundle, config.folder, `${config.binary}.exe`))) throw new Error(`Missing ${config.name} runtime.`);
  }
  for (const name of ["voice-supervisor.mjs", "web-supervisor.mjs"])
    if (fileDigest(join(bundle, "scripts", name)) !== fileDigest(join(root, "scripts", name)))
      throw new Error(`Stale packaged supervisor: ${name}`);
  const actual = serviceBundleFiles(bundle);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files))
    throw new Error("Service runtime file integrity does not match its manifest.");
  return manifest;
}

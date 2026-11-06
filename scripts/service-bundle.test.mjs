import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  SERVICE_BUILDS,
  serviceBundleFiles,
  serviceSourceDigest,
  verifyServiceBundle,
  withinWorkspace,
  pruneServiceBuildCaches,
} from "./service-bundle.mjs";

it("rejects stale source, corrupted runtime bytes and local secrets before packaging", () => {
  const root = mkdtempSync(join(tmpdir(), "verbo-service-bundle-")),
    bundle = join(root, "resources/services");
  const file = (path, content) => {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, content);
  };
  try {
    const manifest = { version: 1, platform: "win32", arch: "x64", services: {}, files: {} };
    for (const name of ["prepare-services.mjs", "service-bundle.mjs", "voice-supervisor.mjs", "web-supervisor.mjs"])
      file(join(root, "scripts", name), name);
    for (const name of ["voice-supervisor.mjs", "web-supervisor.mjs"]) file(join(bundle, "scripts", name), name);
    for (const config of SERVICE_BUILDS) {
      file(join(root, config.folder, config.module, "app.py"), "source");
      for (const name of ["freeze.py", "requirements.txt", "requirements-build.txt"]) file(join(root, config.folder, name), name);
      file(join(bundle, config.folder, `${config.binary}.exe`), "compiled");
      manifest.services[config.name] = { source: serviceSourceDigest(root, config) };
    }
    manifest.files = serviceBundleFiles(bundle);
    file(join(bundle, "manifest.json"), JSON.stringify(manifest));
    expect(verifyServiceBundle({ root, bundle }).version).toBe(1);
    file(join(bundle, "voice-service/_internal/package.dist-info/licenses/__pycache__/AUTHORS.pyc"), "cache");
    expect(() => serviceBundleFiles(bundle)).toThrow("Local state");
    pruneServiceBuildCaches(bundle);
    expect(verifyServiceBundle({ root, bundle }).version).toBe(1);
    const binary = join(bundle, "voice-service/verbo-voice.exe");
    file(binary, "corrupt");
    expect(() => verifyServiceBundle({ root, bundle })).toThrow("integrity");
    file(binary, "compiled");
    file(join(root, "scripts/prepare-services.mjs"), "new recipe");
    expect(() => verifyServiceBundle({ root, bundle })).toThrow("stale");
    file(join(bundle, ".env"), "SECRET");
    expect(() => serviceBundleFiles(bundle)).toThrow("Local state");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("bounds publishing moves to the actual workspace", () => {
  expect(() => withinWorkspace("C:/fixture", "C:/fixture-other/runtime")).toThrow();
  expect(() => withinWorkspace("C:/fixture", "D:/runtime")).toThrow();
  expect(() => withinWorkspace("C:/fixture", "C:/fixture")).toThrow();
  expect(withinWorkspace("C:/fixture", "C:/fixture/resources/services")).toBe(resolve("C:/fixture/resources/services"));
});

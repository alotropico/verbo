import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { aloRuntime } from "./runtime";
import { aloCall, stopAloBridge } from "./client";

const state = vi.hoisted(() => ({ packaged: false, appData: "" }));
vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return state.packaged;
    },
    getPath: () => state.appData,
  },
}));

let directory: string;
let link: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "verbo-global-alo-"));
  state.appData = join(directory, "profiles");
  state.packaged = false;
  link = join(state.appData, "npm/node_modules/alo");
  mkdirSync(join(state.appData, "npm/node_modules"), { recursive: true });
  for (const key of ["VERBO_ALO_NODE", "VERBO_ALO_ENTRY", "VERBO_ALO_PROFILE", "npm_config_prefix"]) vi.stubEnv(key, "");
});
afterEach(async () => {
  await stopAloBridge();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function release(label: string): string {
  const root = join(directory, label);
  mkdirSync(join(root, "dist/cli"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "alo", bin: { alo: "dist/cli/main.js" } }));
  writeFileSync(
    join(root, "dist/cli/main.js"),
    `
    require("node:readline").createInterface({input: process.stdin}).on("line", line => {
      const {id} = JSON.parse(line);
      console.log(JSON.stringify({version:2,id,ok:true,result:{label:${JSON.stringify(label)},profile:process.argv.at(-1)}}));
    });
  `,
  );
  symlinkSync(root, link, "junction");
  return join(realpathSync.native(root), "dist/cli/main.js");
}

it("uses the global installation and the same profile in development and packaged builds", () => {
  const entry = release("first");
  const runtime = aloRuntime();
  expect(runtime.entry).toBe(entry);
  expect(runtime.profile).toBe(join(state.appData, "alo/alo.sqlite"));
  state.packaged = true;
  expect(aloRuntime()).toEqual(runtime);
});

it("switches the running bridge to the new global release on the next request", async () => {
  state.packaged = true;
  release("first");
  const input = { method: "settings.read" as const, context: { actor: "ui" as const, threadId: "t" } };
  const profile = join(state.appData, "alo/alo.sqlite");
  await expect(aloCall(input)).resolves.toEqual({ label: "first", profile });
  unlinkSync(link);
  release("second");
  await expect(aloCall(input)).resolves.toEqual({ label: "second", profile });
}, 30000);

it("rejects an unrelated package and a missing global installation", () => {
  expect(() => aloRuntime()).toThrow(/global Alo installation/);
  release("wrong");
  writeFileSync(join(link, "package.json"), JSON.stringify({ name: "other" }));
  expect(() => aloRuntime()).toThrow(/global Alo installation/);
});

it("keeps explicit development overrides isolated from packaged sessions", () => {
  vi.stubEnv("VERBO_ALO_NODE", process.execPath);
  expect(() => aloRuntime()).toThrow(/three absolute/);
  vi.stubEnv("VERBO_ALO_ENTRY", join(directory, "fixture.js"));
  vi.stubEnv("VERBO_ALO_PROFILE", join(directory, "fixture.sqlite"));
  expect(aloRuntime().node).toBe(process.execPath);
  state.packaged = true;
  expect(() => aloRuntime()).toThrow(/global Alo/);
});

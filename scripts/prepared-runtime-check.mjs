// Drives the real prepared command runtime (resources/alo/node.exe + its installed CLI) through the bridge with an
// isolated profile. It proves discovery, policy/admission, a web action, an owner receipt read, bridge-version
// rejection, stale-bundle rejection and rollback on a failed publication. Exit code 0 only when every check passes.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishAloBundle, verifyAloBundle } from "./alo-bundle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = join(root, "resources/alo");
const owner = resolve(root, "../alo");
const node = join(bundle, "node.exe");
const entry = join(bundle, "app/node_modules/alo/dist/cli/main.js");
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "verbo-prepared-runtime-"));
const profile = join(scratch, "profile.sqlite");
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
}
function call(frame, profilePath = profile) {
  const child = spawnSync(node, [entry, "--machine", "--profile", profilePath], {
    input: JSON.stringify(frame),
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 30000,
    cwd: scratch,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  let response;
  try {
    response = JSON.parse(child.stdout);
  } catch {
    response = undefined;
  }
  return { status: child.status, response };
}
const policy = (actions) => ({
  id: randomUUID(),
  agentId: "commander",
  allowed: { modules: [], actions },
  discoverable: { modules: [], actions },
  exposed: true,
  forbidden: [],
});
const modelContext = (threadId, actions, extra = {}) => ({ actor: "model", threadId, policy: policy(actions), ...extra });

try {
  // Source identity: the installed command runtime matches the Alo sources that built it.
  verifyAloBundle({ bundle, owner });
  check("bundle matches Alo dist digest", true);
  const nodeVersion = spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim().replace(/^v/u, "");
  const declared = JSON.parse(readFileSync(join(bundle, "runtime.json"), "utf8"));
  check("runtime.json matches bundled node and bridge version 2", declared.nodeVersion === nodeVersion && declared.bridgeVersion === 2, {
    declared,
    node: nodeVersion,
  });

  // Real discovery through the catalog.
  const discovery = call({
    version: 2,
    id: "d1",
    method: "catalog",
    args: { operation: "metadata" },
    context: { actor: "ui", threadId: "check" },
  });
  const metadata = discovery.response?.ok ? discovery.response.result : undefined;
  const names = Array.isArray(metadata) ? metadata.map((entry) => entry.name ?? entry.id) : Object.keys(metadata ?? {});
  check("discovery lists commands including web.search and files.list", names.includes("web.search") && names.includes("files.list"), {
    count: names.length,
  });

  // Policy and admission: only the granted action runs; an ungranted one is refused without effect.
  const thread = "prepared-runtime";
  const receiptId = randomUUID();
  const granted = call({
    version: 2,
    id: "i1",
    method: "invoke",
    name: "environment.platform",
    args: {},
    context: modelContext(thread, ["environment.platform"], { receiptId }),
  });
  check(
    "granted action executes with an owner receipt",
    granted.response?.ok && granted.response.result?.status === "success",
    granted.response,
  );
  const refused = call({
    version: 2,
    id: "i2",
    method: "invoke",
    name: "files.list",
    args: {},
    context: modelContext(thread, ["environment.platform"]),
  });
  check(
    "ungranted action is refused",
    refused.response?.ok === false || ["denied", "error"].includes(refused.response?.result?.status),
    refused.response,
  );

  // Web action without a trusted binding fails closed with a typed error (no network, no crash).
  const web = call({
    version: 2,
    id: "w1",
    method: "invoke",
    name: "web.search",
    args: { query: "verbo" },
    context: modelContext(thread, ["web.search"]),
  });
  const webResult = web.response?.result;
  check(
    "web action without a binding fails closed with a typed error",
    web.response?.ok && webResult?.status !== "success" && typeof webResult?.code === "string",
    web.response,
  );

  // Owner receipt read for the action executed above.
  const read = call({ version: 2, id: "r1", method: "receipts.read", args: { receiptId }, context: { actor: "ui", threadId: thread } });
  check(
    "owner receipt read returns the executed receipt",
    read.response?.ok === true && JSON.stringify(read.response.result).includes("environment.platform"),
    read.response,
  );

  // Incompatible bridge versions are rejected.
  const old = call({
    version: 1,
    id: "v1",
    method: "catalog",
    args: { operation: "metadata" },
    context: { actor: "ui", threadId: "check" },
  });
  check("incompatible bridge version is rejected", old.response?.ok !== true, old.response);

  // A stale or incomplete bundle is rejected before packaging.
  const fakeOwner = join(scratch, "owner");
  const fakeBundle = join(scratch, "fake-bundle");
  mkdirSync(join(fakeOwner, "dist/cli"), { recursive: true });
  writeFileSync(join(fakeOwner, "dist/cli/main.js"), "owner build");
  mkdirSync(join(fakeBundle, "app/node_modules/alo/dist/cli"), { recursive: true });
  writeFileSync(join(fakeBundle, "app/node_modules/alo/dist/cli/main.js"), "older build");
  writeFileSync(join(fakeBundle, "node.exe"), "x");
  let rejected = "";
  try {
    verifyAloBundle({ bundle: fakeBundle, owner: fakeOwner });
  } catch (error) {
    rejected = String(error.message);
  }
  check("stale bundle is rejected", /stale/u.test(rejected), rejected);

  // A failed publication restores the previous verified bundle.
  const live = join(scratch, "live");
  cpSync(bundle, live, { recursive: true });
  const prepared = join(scratch, "prepared");
  mkdirSync(prepared);
  let failed = false;
  let calls = 0;
  try {
    publishAloBundle({
      prepared,
      bundle: live,
      backup: join(scratch, "backup"),
      rename: (from, to) => {
        calls += 1;
        if (calls === 2) throw new Error("simulated publish failure");
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
      },
    });
  } catch {
    failed = true;
  }
  let restored = true;
  try {
    verifyAloBundle({ bundle: live, owner });
  } catch {
    restored = false;
  }
  check("failed publication preserves the previous verified bundle", failed && restored && existsSync(join(live, "node.exe")), {
    failed,
    restored,
  });
} catch (error) {
  check("check harness completed", false, String(error?.stack ?? error));
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

const failures = results.filter((entry) => !entry.ok);
console.log(JSON.stringify({ passed: results.length - failures.length, failed: failures.length, results }, null, 2));
process.exit(failures.length === 0 ? 0 : 1);

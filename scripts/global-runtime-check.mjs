// Test the global CLI against a disposable profile. No personal data, network or inference.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalAlo } from "../src/main/alo/global-runtime.mjs";

const { node, entry } = globalAlo();
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "verbo-global-runtime-"));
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
  const nodeVersion = spawnSync(node, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim().replace(/^v/u, "");
  check("global Node.js is version 24 or newer", Number(nodeVersion.split(".")[0]) >= 24, { nodeVersion, entry });
  const api = createRequire(entry)("../client.js");
  check("global Alo exposes client API v1", api.clientVersion === 1 && [
    "matchScopes", "selectVault", "createRoutingInventory", "resolveFileReference", "resolveContainedPath", "readImageMeta", "extractPdfText",
  ].every((key) => typeof api[key] === "function"));
  const entities = call({ version: 2, id: "global-entities", method: "entities.resolve",
    args: { root: "unregistered", action: "list", candidates: [{ kind: "example" }] },
    context: { actor: "ui", threadId: "check" } });
  check("global Alo supports entity requests and requires a readable scope", entities.response?.ok && entities.response.result?.status === "denied");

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
  const thread = "global-runtime";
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

} catch (error) {
  check("check harness completed", false, String(error?.stack ?? error));
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

const failures = results.filter((entry) => !entry.ok);
console.log(JSON.stringify({ passed: results.length - failures.length, failed: failures.length, results }, null, 2));
process.exit(failures.length === 0 ? 0 : 1);

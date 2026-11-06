import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyServiceBundle } from "./service-bundle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2),
  assetsIndex = args.indexOf("--assets");
if (assetsIndex >= 0 && (!args[assetsIndex + 1] || args[assetsIndex + 1].startsWith("--"))) throw new Error("--assets requires a folder.");
const assets = assetsIndex >= 0 ? resolve(args[assetsIndex + 1]) : undefined;
const online = args.includes("--online");
if (args.some((arg, index) => arg !== "--assets" && arg !== "--online" && !(assetsIndex >= 0 && index === assetsIndex + 1)))
  throw new Error("Use services:verify [--assets <folder>] [--online].");
const world = join(root, ".tmp/scratch", `${new Date().toISOString().slice(0, 10)}-service-acceptance-${randomUUID()}`);
mkdirSync(world, { recursive: true });
const manifest = verifyServiceBundle({ root });
const report = {
  startedAt: new Date().toISOString(),
  status: "running",
  scope: "frozen Windows helper execution; no installer, microphone, playback or model download",
  world,
  checks: [],
  services: manifest.services,
};
const check = (name, data = {}) => {
  report.checks.push({ name, passed: true, ...data });
  console.log(`Passed: ${name}`);
};
const save = () => writeFileSync(join(world, "result.json"), JSON.stringify(report, null, 2));
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
async function withService(kind, providedAssets, run) {
  const port = await freePort(),
    token = randomUUID() + randomUUID(),
    folder = join(root, "resources/services", `${kind}-service`);
  const env = { ...process.env, PATH: join(process.env.SystemRoot ?? "C:/Windows", "System32"), PYINSTALLER_SUPPRESS_SPLASH_SCREEN: "1" };
  for (const key of [
    "PYTHONPATH",
    "PYTHONHOME",
    "VIRTUAL_ENV",
    "VERBO_VOICE_STT_DIR",
    "VERBO_VOICE_PIPER",
    "VERBO_VOICE_VOICES",
    "SEARXNG_SETTINGS_PATH",
  ])
    delete env[key];
  if (kind === "voice")
    Object.assign(env, {
      VERBO_VOICE_TOKEN: token,
      VERBO_VOICE_HOST: "127.0.0.1",
      VERBO_VOICE_PORT: String(port),
      VERBO_VOICE_ENGINES: "real",
      VERBO_VOICE_STT_DIR: join(providedAssets ?? join(world, "absent-assets"), "stt/faster-whisper-small"),
      VERBO_VOICE_PIPER: join(providedAssets ?? join(world, "absent-assets"), "piper/piper.exe"),
      VERBO_VOICE_VOICES: join(providedAssets ?? join(world, "absent-assets"), "voices"),
    });
  else
    Object.assign(env, {
      VERBO_WEB_TOKEN: token,
      VERBO_WEB_HOST: "127.0.0.1",
      VERBO_WEB_PORT: String(port),
      VERBO_WEB_RUNTIME_DIR: join(world, "web-state"),
    });
  const child = spawn(join(folder, `verbo-${kind}.exe`), [], {
    cwd: world,
    env,
    windowsHide: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-32768);
    });
  const base = `http://127.0.0.1:${port}`,
    headers = { Authorization: `Bearer ${token}` };
  try {
    let health;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`${kind} exited (${child.exitCode}): ${output.slice(-4000)}`);
      try {
        const response = await fetch(base + "/v1/health", { headers, signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          health = await response.json();
          break;
        }
      } catch {
        /* Starting. */
      }
      await delay(250);
    }
    assert(health, `${kind} did not become reachable: ${output.slice(-4000)}`);
    assert.equal(health.identity, `verbo-${kind}`);
    assert.equal(health.apiVersion, "1");
    const unauthenticated = await fetch(base + "/v1/health");
    assert([401, 403].includes(unauthenticated.status));
    check(`${kind} frozen process identity and bearer authentication`, { health, noPythonOnPath: true });
    await run({ base, headers, health });
  } finally {
    if (!spawnError && child.exitCode === null && child.signalCode === null) child.kill();
    if (!spawnError && child.exitCode === null && child.signalCode === null) await new Promise((done) => child.once("close", done));
    writeFileSync(join(world, `${kind}-${providedAssets ? "assets" : "empty"}.log`), output.replaceAll(token, "[redacted]"));
  }
}

try {
  await withService("voice", undefined, async ({ health }) => {
    assert.equal(health.stt.ready, false);
    assert.equal(health.tts.ready, false);
    check("missing external voice assets remain an honest unavailable capability");
  });
  if (assets) {
    assert(existsSync(join(assets, "stt/faster-whisper-small/model.bin")), "Whisper test assets missing.");
    await withService("voice", assets, async ({ base, headers, health }) => {
      assert.equal(health.stt.ready, true, JSON.stringify(health));
      assert.equal(health.tts.ready, true, JSON.stringify(health));
      const voices = await (await fetch(base + "/v1/voices", { headers })).json();
      check("frozen voice helper reads separately supplied voice assets", { voices });
      const response = await fetch(base + "/v1/synthesize", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Verbo speech is ready." }),
        signal: AbortSignal.timeout(40_000),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const wav = Buffer.from(await response.arrayBuffer());
      assert(wav.length > 44 && wav.subarray(0, 4).toString() === "RIFF" && wav.subarray(8, 12).toString() === "WAVE");
      writeFileSync(join(world, "speech-roundtrip.wav"), wav);
      check("real Piper synthesis through the frozen service", { bytes: wav.length });
      const form = new FormData();
      form.append("audio", new Blob([wav], { type: "audio/wav" }), "fixture.wav");
      form.append("language", "en");
      const transcribed = await fetch(base + "/v1/transcribe", {
        method: "POST",
        headers,
        body: form,
        signal: AbortSignal.timeout(100_000),
      });
      assert.equal(transcribed.status, 200, await transcribed.clone().text());
      const text = await transcribed.json();
      assert.equal(typeof text.text, "string");
      assert(text.text.trim().length > 0);
      check("real local Whisper transcription through the frozen service", { result: text });
    });
  } else report.voiceAssets = "not supplied; synthesis/transcription not run";
  await withService("web", undefined, async ({ base, headers, health }) => {
    assert.equal(health.ready, true, JSON.stringify(health));
    check("frozen web helper initializes its pinned SearXNG engines", { engines: health.engines });
    const invalid = await fetch(base + "/v1/search", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "fixture", engines: ["invented"] }),
    });
    assert.equal(invalid.status, 422);
    check("frozen web endpoint validates engine authority");
    if (online) {
      const response = await fetch(base + "/v1/search", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "Electron JavaScript", engines: ["wikipedia"], category: "general", timeoutMs: 4000 }),
        signal: AbortSignal.timeout(7000),
      });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      report.onlineSearch = { results: data.results?.length ?? 0, failures: data.unresponsiveEngines ?? [] };
      check("frozen web search returns a bounded structured provider result", report.onlineSearch);
    } else report.onlineSearch = "not requested";
  });
  verifyServiceBundle({ root });
  check("frozen execution leaves packaged runtime bytes unchanged");
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.error = String(error.stack ?? error).slice(0, 8000);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  save();
  console.log(`Service acceptance: ${report.status}. Record: ${join(world, "result.json")}`);
}

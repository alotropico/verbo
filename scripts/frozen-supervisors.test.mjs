import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createVoiceSupervisor } from "./voice-supervisor.mjs";
import { createWebSupervisor } from "./web-supervisor.mjs";

it.each(["voice", "web"])("starts the frozen %s helper directly and keeps mutable data outside its installed folder", async (kind) => {
  const root = mkdtempSync(join(tmpdir(), "verbo-frozen-supervisor-")),
    serviceRoot = join(root, "installed"),
    dataRoot = join(root, "user");
  mkdirSync(serviceRoot);
  mkdirSync(dataRoot);
  const exe = join(serviceRoot, `verbo-${kind}.exe`);
  writeFileSync(exe, "fixture");
  const calls = [];
  let probes = 0;
  const child = {
    pid: 12345,
    exitCode: null,
    killed: false,
    on: () => {},
    kill() {
      this.killed = true;
      this.exitCode = 0;
    },
  };
  const create = kind === "voice" ? createVoiceSupervisor : createWebSupervisor;
  const supervisor = create({
    serviceRoot,
    tokenPath: join(dataRoot, `${kind}-token`),
    fetchImpl: async () => {
      if (++probes === 1) throw Object.assign(new TypeError("connection refused"), { cause: { code: "ECONNREFUSED" } });
      return {
        ok: true,
        status: 200,
        json: async () => ({ identity: `verbo-${kind}`, apiVersion: "1", instanceId: "a".repeat(32), ready: true, engines: [] }),
      };
    },
    spawnImpl: (...args) => {
      calls.push(args);
      return child;
    },
  });
  try {
    expect((await supervisor.ensure()).mode).toBe("started");
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(exe);
    expect(calls[0][1]).toEqual([]);
    expect(calls[0][2]).toMatchObject({ windowsHide: true, cwd: serviceRoot });
    if (kind === "voice") expect(calls[0][2].env.VERBO_VOICE_STT_DIR).toBe(join(dataRoot, "voice-assets/stt/faster-whisper-small"));
    else expect(calls[0][2].env.VERBO_WEB_RUNTIME_DIR).toBe(join(dataRoot, "web-runtime"));
  } finally {
    supervisor.stopOwned();
    rmSync(root, { recursive: true, force: true });
  }
});

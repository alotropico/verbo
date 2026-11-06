import { describe, expect, it, vi } from "vitest";
import { createServiceManager } from "./service-manager";

function harness(options?: { ollamaUp?: boolean }): {
  manager: ReturnType<typeof createServiceManager>;
  counts: () => { spawned: number; killed: number; voiceStarts: number };
} {
  let up = options?.ollamaUp ?? false;
  let spawned = 0;
  let killed = 0;
  let voiceStarts = 0;
  const manager = createServiceManager({
    probeOllama: async () => ({
      ok: up,
      version: up ? "test" : null,
    }),
    spawnOllama: () => {
      spawned += 1;
      up = true;
      return {
        pid: 41,
        kill: () => {
          killed += 1;
          up = false;
        },
      };
    },
    waitOllama: async () => true,
    ensureVoice: async () => {
      voiceStarts += 1;
      return {
        mode: "started",
        detail: "Voice started.",
        pid: 42,
        owned: true,
      };
    },
    stopVoiceSpawned: () => undefined,
    stopVoiceVerified: async () => ({ ok: true, summary: "Stopped voice." }),
  });
  return {
    manager,
    counts: () => ({ spawned, killed, voiceStarts }),
  };
}

describe("service manager", () => {
  it("does not spawn Ollama if the window quits while its initial probe is pending", async () => {
    let release!: (value: { ok: boolean; version: null }) => void;
    const spawn = vi.fn(() => ({ pid: 41, kill: vi.fn() }));
    const manager = createServiceManager({
      probeOllama: () => new Promise((resolve) => { release = resolve; }),
      spawnOllama: spawn,
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "Ready", pid: 42, owned: true }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "Stopped" }),
    });
    const boot = manager.boot();
    await manager.shutdown();
    release({ ok: false, version: null });
    await boot;
    expect(spawn).not.toHaveBeenCalled();
    await manager.start("ollama");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("kills an app-owned process even when shutdown precedes service readiness", async () => {
    let ready!: (value: boolean) => void;
    const kill = vi.fn();
    const wait = vi.fn(() => new Promise<boolean>((resolve) => { ready = resolve; }));
    const manager = createServiceManager({
      probeOllama: async () => ({ ok: false, version: null }),
      spawnOllama: () => ({ pid: 41, kill }),
      waitOllama: wait,
      ensureVoice: async () => ({ mode: "started", detail: "Ready", pid: 42, owned: true }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "Stopped" }),
    });
    const boot = manager.boot();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    await manager.shutdown();
    expect(kill).toHaveBeenCalledTimes(1);
    ready(true);
    await boot;
    expect(manager.snapshot().ollama.state).not.toBe("ready");
    expect(kill).toHaveBeenCalledTimes(1);
  });
  it("starts Ollama once and leaves voice stopped until requested", async () => {
    const { manager, counts } = harness();
    const [first, second] = await Promise.all([
      manager.boot(),
      manager.start("ollama"),
    ]);
    expect(first.state).toBe("ready");
    expect(second.owned).toBe(true);
    expect(counts().spawned).toBe(1);
    expect(manager.snapshot().voice.state).toBe("stopped");
    expect(counts().voiceStarts).toBe(0);
    await manager.ensureVoice();
    expect(counts().voiceStarts).toBe(1);
  });

  it("does not restart a service stopped for this session", async () => {
    const { manager, counts } = harness({ ollamaUp: true });
    await manager.boot();
    expect(manager.snapshot().ollama.reused).toBe(true);
    const stopped = await manager.stop("ollama");
    expect(stopped.ok).toBe(false);
    await manager.ensureVoice();
    expect(counts().voiceStarts).toBe(1);
    await manager.stop("voice");
    await manager.ensureVoice();
    expect(counts().voiceStarts).toBe(1);
    await manager.start("voice");
    expect(counts().voiceStarts).toBe(2);
  });

  it("shuts down only the Ollama process this app spawned", async () => {
    const { manager, counts } = harness();
    await manager.boot();
    await manager.shutdown();
    expect(counts().killed).toBe(1);
    const reused = harness({ ollamaUp: true });
    await reused.manager.boot();
    await reused.manager.shutdown();
    expect(reused.counts().killed).toBe(0);
  });

  it("stops web without suppressing or stopping voice or Ollama (I-02)", async () => {
    const calls = { voiceVerified: 0, voiceSpawned: 0, webVerified: 0, webSpawned: 0, ollamaKilled: 0 };
    const manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "test" }),
      spawnOllama: () => ({ pid: 1, kill: () => void (calls.ollamaKilled += 1) }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "Voice started.", pid: 42, owned: true }),
      stopVoiceSpawned: () => void (calls.voiceSpawned += 1),
      stopVoiceVerified: async () => {
        calls.voiceVerified += 1;
        return { ok: true, summary: "Stopped voice." };
      },
      ensureWeb: async () => ({ mode: "started", detail: "Web started.", pid: 43, owned: true }),
      stopWebSpawned: () => void (calls.webSpawned += 1),
      stopWebVerified: async () => {
        calls.webVerified += 1;
        return { ok: true, summary: "Stopped web." };
      },
    });
    await manager.boot();
    await manager.ensureVoice();
    await manager.ensureWeb();
    const before = manager.snapshot();
    const result = await manager.stop("web");
    expect(result.ok).toBe(true);
    const after = manager.snapshot();
    expect(after.web.suppressed).toBe(true);
    expect(after.voice).toEqual(before.voice);
    expect(after.voice.suppressed).toBe(false);
    expect(after.ollama).toEqual(before.ollama);
    expect(calls.voiceVerified).toBe(0);
    expect(calls.voiceSpawned).toBe(0);
    expect(calls.ollamaKilled).toBe(0);
    expect(calls.webVerified).toBe(1);
  });

  describe("web lifecycle ownership", () => {
    function webHarness(): {
      manager: ReturnType<typeof createServiceManager>;
      calls: { starts: number; killedSpawned: number; verifiedStops: number };
      finishStart: (mode?: string) => void;
    } {
      const calls = { starts: 0, killedSpawned: 0, verifiedStops: 0 };
      let release: (value: { mode: string; detail: string; pid: number | null; owned: boolean }) => void = () => undefined;
      const manager = createServiceManager({
        probeOllama: async () => ({ ok: true, version: "test" }),
        spawnOllama: () => ({ pid: 1, kill: () => undefined }),
        waitOllama: async () => true,
        ensureVoice: async () => ({ mode: "started", detail: "Voice started.", pid: 42, owned: true }),
        stopVoiceSpawned: () => undefined,
        stopVoiceVerified: async () => ({ ok: true, summary: "Stopped voice." }),
        ensureWeb: () => {
          calls.starts += 1;
          return new Promise((resolve) => {
            release = resolve;
          });
        },
        stopWebSpawned: () => void (calls.killedSpawned += 1),
        stopWebVerified: async () => {
          calls.verifiedStops += 1;
          return { ok: true, summary: "Stopped web." };
        },
      });
      return { manager, calls, finishStart: (mode = "started") => release({ mode, detail: `Web ${mode}.`, pid: mode === "started" ? 43 : null, owned: mode === "started" }) };
    }

    it("shares one concurrent start between waiters", async () => {
      const { manager, calls, finishStart } = webHarness();
      const first = manager.ensureWeb();
      const second = manager.ensureWeb();
      finishStart();
      const [a, b] = await Promise.all([first, second]);
      expect(calls.starts).toBe(1);
      expect(a.state).toBe("ready");
      expect(b).toBe(a);
    });

    it("does not revive an explicitly stopped service until a manual Start clears suppression", async () => {
      const { manager, calls, finishStart } = webHarness();
      const stopped = await manager.stop("web");
      expect(stopped.ok).toBe(true);
      const view = await manager.ensureWeb();
      expect(view.state).toBe("stopped");
      expect(view.suppressed).toBe(true);
      expect(calls.starts).toBe(0);
      const restarted = manager.start("web");
      await Promise.resolve();
      await Promise.resolve();
      finishStart();
      expect((await restarted).state).toBe("ready");
      expect(calls.starts).toBe(1);
      expect(manager.snapshot().web.suppressed).toBe(false);
    });

    it("kills a start that completes after Stop and keeps the service suppressed", async () => {
      const { manager, calls, finishStart } = webHarness();
      const pending = manager.ensureWeb();
      await Promise.resolve();
      const stopping = manager.stop("web");
      finishStart();
      await pending;
      await stopping;
      expect(calls.killedSpawned).toBeGreaterThanOrEqual(1);
      expect(manager.snapshot().web.state).toBe("stopped");
      expect(manager.snapshot().web.suppressed).toBe(true);
      expect((await manager.ensureWeb()).state).toBe("stopped");
      expect(calls.starts).toBe(1);
    });

    it("reports a failed start as an error with no owned child", async () => {
      const { manager, finishStart } = webHarness();
      const pending = manager.ensureWeb();
      finishStart("unavailable");
      const view = await pending;
      expect(view).toMatchObject({ state: "error", owned: false, pid: null });
      expect(view.error).toContain("unavailable");
    });
  });

  it("stopping voice leaves web and Ollama untouched (both directions of service isolation)", async () => {
    const calls = { webVerified: 0, webSpawned: 0, ollamaKilled: 0, voiceVerified: 0 };
    const manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "test" }),
      spawnOllama: () => ({ pid: 1, kill: () => void (calls.ollamaKilled += 1) }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "Voice started.", pid: 42, owned: true }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => {
        calls.voiceVerified += 1;
        return { ok: true, summary: "Stopped voice." };
      },
      ensureWeb: async () => ({ mode: "started", detail: "Web started.", pid: 43, owned: true }),
      stopWebSpawned: () => void (calls.webSpawned += 1),
      stopWebVerified: async () => {
        calls.webVerified += 1;
        return { ok: true, summary: "Stopped web." };
      },
    });
    await manager.boot();
    await manager.ensureVoice();
    await manager.ensureWeb();
    const before = manager.snapshot();
    await manager.stop("voice");
    const after = manager.snapshot();
    expect(after.web).toEqual(before.web);
    expect(after.web.suppressed).toBe(false);
    expect(after.ollama).toEqual(before.ollama);
    expect(after.voice.suppressed).toBe(true);
    expect(calls).toMatchObject({ webVerified: 0, webSpawned: 0, ollamaKilled: 0, voiceVerified: 1 });
  });
});

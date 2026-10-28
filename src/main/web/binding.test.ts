import { describe, expect, it, vi } from "vitest";
import { createServiceManager, type ServiceView } from "../services/service-manager";
import type { WebStatus } from "../../shared/web";
import { getDefaultWebSettings } from "../../shared/web-settings";
import { createWebBindingResolver, webSettingsVersion, type ResolveWebBinding } from "./binding";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const readyView = (over: Partial<ServiceView> = {}): ServiceView => ({
  name: "web",
  state: "ready",
  owned: true,
  reused: false,
  identity: "verbo-web",
  pid: 1,
  error: null,
  suppressed: false,
  detail: "Web search service started.",
  ...over,
});
const goodStatus: WebStatus = {
  ok: true,
  identity: "verbo-web",
  apiVersion: "1",
  instanceId: INSTANCE,
  ready: true,
  engines: ["duckduckgo"],
};

function resolver(over: Partial<Parameters<typeof createWebBindingResolver>[0]> = {}): {
  resolve: ResolveWebBinding;
  calls: { ensure: number; status: number };
} {
  const calls = { ensure: 0, status: 0 };
  const resolve = createWebBindingResolver({
    ensureWeb: async () => {
      calls.ensure += 1;
      return readyView();
    },
    status: async () => {
      calls.status += 1;
      return goodStatus;
    },
    loadSettings: getDefaultWebSettings,
    tokenPath: () => "C:/token",
    baseUrl: "http://127.0.0.1:8766",
    ...over,
  });
  return { resolve, calls };
}

describe("web binding resolver (R-02)", () => {
  it("returns a complete validated binding from the authenticated health instance and owner settings", async () => {
    const { resolve, calls } = resolver();
    const result = await resolve();
    expect(result).toEqual({
      ok: true,
      binding: {
        baseUrl: "http://127.0.0.1:8766",
        apiVersion: "1",
        serviceInstanceId: INSTANCE,
        tokenPath: "C:/token",
        settingsVersion: webSettingsVersion(getDefaultWebSettings()),
        settings: { engines: ["duckduckgo", "brave", "bing"], timeoutMs: 8000 },
      },
    });
    expect(calls).toEqual({ ensure: 1, status: 1 });
    expect(webSettingsVersion({ ...getDefaultWebSettings(), timeoutMs: 9000 })).not.toBe(webSettingsVersion(getDefaultWebSettings()));
  });

  it("maps explicit stop, startup failure, offline, unauthorized, incompatible and not-ready without a binding", async () => {
    const run = async (over: Partial<Parameters<typeof createWebBindingResolver>[0]>): Promise<{ ok: false; code: string }> =>
      (await resolver(over).resolve()) as { ok: false; code: string };
    expect((await run({ ensureWeb: async () => readyView({ state: "stopped", suppressed: true }) })).code).toBe("web_stopped");
    expect((await run({ ensureWeb: async () => readyView({ state: "error", error: "no python" }) })).code).toBe("web_unavailable");
    expect((await run({ status: async () => ({ ok: false, code: "offline", detail: "x" }) })).code).toBe("web_offline");
    expect((await run({ status: async () => ({ ok: false, code: "unauthorized", detail: "x" }) })).code).toBe("web_unauthorized");
    expect((await run({ status: async () => ({ ok: false, code: "incompatible", detail: "x" }) })).code).toBe("web_incompatible");
    expect((await run({ status: async () => ({ ...goodStatus, ready: false, detail: "initializing" }) })).code).toBe("web_not_ready");
    expect((await run({ ensureWeb: async () => Promise.reject(new Error("boom")) })).code).toBe("web_unavailable");
  });

  it("does not start anything when already cancelled, and a cancelled waiter does not stop the shared start", async () => {
    const stopped = vi.fn();
    let release: (value: { mode: string; detail: string; pid: number | null; owned: boolean }) => void = () => undefined;
    let starts = 0;
    const manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "t" }),
      spawnOllama: () => ({ pid: 1, kill: () => undefined }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "", pid: null, owned: false }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "" }),
      ensureWeb: () => {
        starts += 1;
        return new Promise((resolve) => (release = resolve));
      },
      stopWebSpawned: stopped,
      stopWebVerified: async () => ({ ok: true, summary: "" }),
    });
    const make = (): ResolveWebBinding =>
      createWebBindingResolver({
        ensureWeb: () => manager.ensureWeb(),
        status: async () => goodStatus,
        loadSettings: getDefaultWebSettings,
        tokenPath: () => "t",
      });
    const resolve = make();
    const preCancelled = new AbortController();
    preCancelled.abort();
    expect(await resolve(preCancelled.signal)).toMatchObject({ ok: false, code: "cancelled" });
    expect(starts).toBe(0);

    const first = new AbortController();
    const cancelledWaiter = resolve(first.signal);
    const activeWaiter = resolve(new AbortController().signal);
    first.abort();
    expect(await cancelledWaiter).toMatchObject({ ok: false, code: "cancelled" });
    release({ mode: "started", detail: "Web search service started.", pid: 7, owned: true });
    expect(await activeWaiter).toMatchObject({ ok: true });
    expect(starts).toBe(1);
    expect(stopped).not.toHaveBeenCalled();
    expect(manager.snapshot().web.state).toBe("ready");
  });

  it("honors a stop that happened after the service had been used: no revival because a token file remains", async () => {
    const manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "t" }),
      spawnOllama: () => ({ pid: 1, kill: () => undefined }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "", pid: null, owned: false }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "" }),
      ensureWeb: async () => ({ mode: "started", detail: "ok", pid: 2, owned: true }),
      stopWebSpawned: () => undefined,
      stopWebVerified: async () => ({ ok: true, summary: "" }),
    });
    const status = vi.fn(async () => goodStatus);
    const resolve = createWebBindingResolver({
      ensureWeb: () => manager.ensureWeb(),
      status,
      loadSettings: getDefaultWebSettings,
      tokenPath: () => "t",
    });
    expect(await resolve()).toMatchObject({ ok: true });
    await manager.stop("web");
    status.mockClear();
    expect(await resolve()).toMatchObject({ ok: false, code: "web_stopped" });
    expect(status).not.toHaveBeenCalled();
    await manager.start("web");
    expect(await resolve()).toMatchObject({ ok: true });
  });
});

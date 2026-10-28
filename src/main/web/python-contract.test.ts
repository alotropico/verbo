import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { webBindings } from "../../../../alo/src/modules/web";
import { initializeProfile } from "../../../../alo/src/profile/database";
import { createInvocationPolicy } from "../../../../alo/src/engine/policy";
import type { ActionContext } from "../../../../alo/src/engine/registry";
import { createWebClient } from "./client";
import { startPythonWebHost, type PythonWebHost } from "../test-support/web-host";

let host: PythonWebHost;

beforeAll(async () => {
  host = await startPythonWebHost({
    results: [
      { title: "Contract page", url: "https://example.com/contract", snippet: "Served by the real HTTP host.", engine: "duckduckgo" },
    ],
  });
}, 40_000);
afterAll(async () => {
  await host?.stop();
});

function fixtureContext(overrides: Record<string, unknown> = {}): ActionContext {
  return {
    actor: "model" as const,
    threadId: "thread-contract",
    invocation: createInvocationPolicy({
      id: `invocation-${Math.random().toString(16).slice(2)}`,
      agentId: "commander",
      exposed: true,
      allowed: { modules: ["web"], actions: [] },
      discoverable: { modules: ["web"], actions: [] },
      forbidden: [],
    }),
    webBinding: {
      baseUrl: host.baseUrl,
      apiVersion: "1",
      serviceInstanceId: host.instanceId,
      tokenPath: host.tokenPath,
      settingsVersion: "abcdef0123456789abcdef",
      settings: { engines: ["duckduckgo", "wikipedia"] as ("duckduckgo" | "wikipedia")[], timeoutMs: 4000 },
    },
    ...overrides,
  };
}

describe("Alo web.search against the real Python HTTP host (I-01 / R-02 / R-07)", () => {
  it("reaches /v1/search, sends the owner settings, and receives the same verified instance identity", async () => {
    const db = initializeProfile(new DatabaseSync(":memory:"));
    const handlers = webBindings(() => db).handlers;
    const result = await handlers["web.search"]!({ query: "contract" }, fixtureContext());
    expect(result.status).toBe("success");
    expect(JSON.stringify(result.data)).toContain("https://example.com/contract");
    const last = host.calls().at(-1)!;
    expect(last).toMatchObject({
      query: "contract",
      engines: ["duckduckgo", "wikipedia"],
      timeout_ms: 4000,
      category: "general",
      pageno: 1,
    });
  });

  it("health and search carry one instance id; an unexpected instance, wrong token or older service are rejected", async () => {
    const db = initializeProfile(new DatabaseSync(":memory:"));
    const handlers = webBindings(() => db).handlers;
    const client = createWebClient({
      baseUrl: host.baseUrl,
      token: host.token,
      getSettings: () => ({ engines: ["duckduckgo"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 4000 }),
    });
    const status = await client.status();
    expect(status.ok && status.instanceId).toBe(host.instanceId);
    const changed = await handlers["web.search"]!(
      { query: "contract" },
      fixtureContext({
        webBinding: { ...fixtureContext().webBinding, serviceInstanceId: "ffffffffffffffffffffffffffffffff" },
      }),
    );
    expect(changed).toMatchObject({ status: "error", code: "web_service_changed" });
    const wrongToken = createWebClient({
      baseUrl: host.baseUrl,
      token: "x".repeat(40),
      getSettings: () => ({ engines: ["duckduckgo"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 4000 }),
    });
    expect(await wrongToken.status()).toMatchObject({ ok: false, code: "unauthorized" });
    const legacy = createWebClient({
      baseUrl: host.baseUrl,
      token: host.token,
      getSettings: () => ({ engines: ["duckduckgo"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 4000 }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ identity: "verbo-web", apiVersion: "1", ready: true, engines: [] }), { status: 200 }),
    });
    expect(await legacy.status()).toMatchObject({ ok: false, code: "incompatible" });
  });
});

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { webBindings } from "../../../../alo/src/modules/web";
import { extractReadableHtml } from "../../../../alo/src/modules/web-handlers";
import { isCaptchaOrBlockError, isUsableOrganicResult } from "../../../../alo/src/web/normalize";
import { parseWindowsCommandLine, validateInspectCommand } from "../../../../alo/src/platform/cli/gateway";
import { initializeProfile } from "../../../../alo/src/profile/database";
import { createInvocationPolicy } from "../../../../alo/src/engine/policy";
import type { ActionContext } from "../../../../alo/src/engine/registry";
import { commandResultFindings } from "./workflow-outcome";
import { startPythonWebHost, pythonAvailable, type PythonWebHost } from "../test-support/web-host";

/** Public IP literal: no DNS lookup, and page fetches are stubbed below. */
const DOC_URL = "https://93.184.216.34/docs";

// web.read pins its connection with node:https; route that one call through the stubbed fetch below.
vi.mock("../../../../alo/src/web/public-network", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../alo/src/web/public-network")>();
  return {
    ...actual,
    fetchPinnedPublic: async (url: string, init: { signal?: AbortSignal; headers?: Record<string, string> }) => {
      await actual.resolvePublicUrl(url, undefined, init.signal);
      return globalThis.fetch(url, { ...init, redirect: "manual" });
    },
  };
});

describe("Stage F: restricted CLI validation", () => {
  it("tokenizes Windows command lines and rejects shells, code execution and metacharacters", () => {
    expect(parseWindowsCommandLine('git log -3 --date=iso')).toMatchObject({ ok: true });
    for (const line of ["powershell -Command dir", "cmd /c dir", "node -e 1", "python -c 1", "git status && del x", "git log | more", "git log > out.txt"]) {
      const parsed = parseWindowsCommandLine(line);
      const validated = parsed.ok ? validateInspectCommand(parsed.executable, parsed.argv) : parsed;
      expect(validated.ok, line).toBe(false);
    }
    const checkout = parseWindowsCommandLine("git checkout main");
    expect(checkout.ok && validateInspectCommand(checkout.executable, checkout.argv).ok).toBe(false);
  });
});

describe("Stage F: provider usability classification", () => {
  it("classifies CAPTCHA/consent errors and pages", () => {
    expect(isCaptchaOrBlockError("CAPTCHA challenge")).toBe(true);
    expect(isCaptchaOrBlockError("HTTP 429 too many requests")).toBe(true);
    expect(isCaptchaOrBlockError("connection reset")).toBe(false);
    expect(isUsableOrganicResult({ title: "Just a moment...", url: "https://x.com/a", snippet: "", engine: "bing" })).toBe(false);
    expect(isUsableOrganicResult({ title: "Before you continue", url: "https://consent.google.com/x", snippet: "", engine: "google" })).toBe(false);
    expect(isUsableOrganicResult({ title: "Docs", url: "https://x.com/docs", snippet: "", engine: "bing" })).toBe(true);
  });

  it("extracts readable text from HTML", () => {
    const page = extractReadableHtml("<html><head><title>T &amp; D</title><style>x{}</style></head><body><script>bad()</script><p>Hello&nbsp;world</p></body></html>");
    expect(page.title).toBe("T & D");
    expect(page.text).toBe("Hello world");
  });
});

describe.skipIf(!pythonAvailable)("Stage F: sequential web fallback and web.read against the real Python host", () => {
  let host: PythonWebHost;
  beforeAll(async () => {
    host = await startPythonWebHost({
      results: [{ title: "Official docs", url: DOC_URL, snippet: "Documentation.", engine: "duckduckgo" }],
    });
  }, 40_000);
  afterAll(async () => host?.stop());
  afterEach(() => vi.unstubAllGlobals());

  const context = (engines: string[], invocationId = `inv-${Math.random().toString(16).slice(2)}`): ActionContext => ({
    actor: "model",
    threadId: "thread-f",
    invocation: createInvocationPolicy({
      id: invocationId,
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
      settings: { engines: engines as never, timeoutMs: 4000 },
    },
  });

  it("queries one provider at a time and stops at the first usable provider", async () => {
    const db = initializeProfile(new DatabaseSync(":memory:"));
    const before = host.calls().length;
    const result = await webBindings(() => db).handlers["web.search"]!({ query: "docs" }, context(["duckduckgo", "brave", "bing"]));
    expect(result.status).toBe("success");
    const calls = host.calls().slice(before);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ engines: ["duckduckgo"] });
    const data = result.data as { failures: unknown[]; providerAttempts: { engine: string; outcome: string }[] };
    expect(data.failures).toEqual([]);
    expect(data.providerAttempts).toEqual([expect.objectContaining({ engine: "duckduckgo", outcome: "usable" })]);
    expect(commandResultFindings(result).join("\n")).not.toContain("results are partial");
  });

  it("falls back past a blocked provider and records it only as a diagnostic", async () => {
    const db = initializeProfile(new DatabaseSync(":memory:"));
    const realFetch = globalThis.fetch;
    // The first provider answers with a CAPTCHA page only; the second provider is the real host.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { engines?: string[] }) : {};
      if (String(input).endsWith("/v1/search") && body.engines?.[0] === "duckduckgo")
        return new Response(
          JSON.stringify({
            instanceId: host.instanceId,
            results: [{ title: "Are you a robot?", url: "https://duckduckgo.com/captcha", snippet: "", engine: "duckduckgo" }],
            unresponsiveEngines: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      return realFetch(input, init);
    });
    const before = host.calls().length;
    const result = await webBindings(() => db).handlers["web.search"]!({ query: "docs" }, context(["duckduckgo", "brave", "bing"]));
    expect(result.status).toBe("success");
    const data = result.data as { providerAttempts: { engine: string; outcome: string }[]; results: { url: string }[] };
    expect(data.providerAttempts.map((attempt) => [attempt.engine, attempt.outcome])).toEqual([
      ["duckduckgo", "captcha_or_block"],
      ["brave", "usable"],
    ]);
    expect(host.calls().slice(before).map((call) => (call as { engines: string[] }).engines)).toEqual([["brave"]]);
    expect(data.results[0]!.url).toBe(DOC_URL);
  });

  it("web.read reads only URLs returned by web.search in the same invocation", async () => {
    const db = initializeProfile(new DatabaseSync(":memory:"));
    const handlers = webBindings(() => db).handlers;
    const ctx = context(["duckduckgo"]);
    expect((await handlers["web.search"]!({ query: "docs" }, ctx)).status).toBe("success");
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === DOC_URL
        ? new Response("<html><title>Docs</title><body><p>Install with npm.</p></body></html>", { status: 200, headers: { "Content-Type": "text/html" } })
        : realFetch(input, init),
    );
    const read = await handlers["web.read"]!({ url: DOC_URL }, ctx);
    expect(read).toMatchObject({ status: "success", data: { url: DOC_URL, title: "Docs", content: "Install with npm." } });
    expect(commandResultFindings(read).join("\n")).toContain(`Web sources:\n${DOC_URL}`);
    // Another invocation, a URL never returned, and a private address are all denied before fetching.
    expect(await handlers["web.read"]!({ url: DOC_URL }, context(["duckduckgo"]))).toMatchObject({ code: "url_not_from_search" });
    expect(await handlers["web.read"]!({ url: "https://93.184.216.34/other" }, ctx)).toMatchObject({ code: "url_not_from_search" });
    expect(await handlers["web.read"]!({ url: "http://127.0.0.1:8080/secret" }, ctx)).toMatchObject({ code: "unsafe_url" });
    // Budget: three reads per invocation.
    await handlers["web.read"]!({ url: DOC_URL }, ctx);
    await handlers["web.read"]!({ url: DOC_URL }, ctx);
    expect(await handlers["web.read"]!({ url: DOC_URL }, ctx)).toMatchObject({ code: "rate_limit_exceeded" });
  });
});

import { describe, expect, it } from "vitest";
import { createWebClient } from "./client";

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("web client", () => {
  it("status returns health when service is compatible", async () => {
    let capturedUrl = "";
    let capturedHeaders: HeadersInit | undefined;

    const client = createWebClient({
      token: "test-token-16-chars-long",
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers;
        return jsonResponse({
          identity: "verbo-web",
          apiVersion: "1",
          instanceId: "0123456789abcdef0123456789abcdef",
          ready: true,
          engines: ["duckduckgo", "brave", "bing"],
        });
      },
    });

    const res = await client.status();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.identity).toBe("verbo-web");
      expect(res.instanceId).toBe("0123456789abcdef0123456789abcdef");
      expect(res.ready).toBe(true);
      expect(res.engines).toEqual(["duckduckgo", "brave", "bing"]);
    }
    expect(capturedUrl).toBe("http://127.0.0.1:8766/v1/health");
    expect((capturedHeaders as Record<string, string>)?.Authorization).toBe("Bearer test-token-16-chars-long");
  });

  it("status treats a service without an instance id as incompatible", async () => {
    const client = createWebClient({
      token: "test-token-16-chars-long",
      fetchImpl: async () => jsonResponse({ identity: "verbo-web", apiVersion: "1", ready: true, engines: ["duckduckgo"] }),
    });
    expect(await client.status()).toMatchObject({ ok: false, code: "incompatible" });
  });

  it("status returns unauthorized without calling fetch when token is missing", async () => {
    let called = false;
    const client = createWebClient({
      readToken: () => null,
      fetchImpl: async () => {
        called = true;
        return jsonResponse({});
      },
    });

    const res = await client.status();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("unauthorized");
    }
    expect(called).toBe(false);
  });

  it("status returns offline when connection fails", async () => {
    const client = createWebClient({
      token: "test-token-16-chars-long",
      fetchImpl: async () => {
        const err = new TypeError("fetch failed");
        Object.assign(err, { cause: { code: "ECONNREFUSED" } });
        throw err;
      },
    });

    const res = await client.status();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("offline");
    }
  });

  it("exposes only the service health check", () => {
    expect(Object.keys(createWebClient({}))).toEqual(["status"]);
  });
});

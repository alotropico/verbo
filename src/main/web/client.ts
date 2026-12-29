import { DEFAULT_WEB_BASE_URL, parseWebBaseUrl, WEB_API_VERSION, WEB_IDENTITY, type EngineId, type WebStatus } from "../../shared/web";
import { readWebToken } from "./token-path";

export type WebClientOptions = {
  baseUrl?: string;
  token?: string;
  readToken?: () => string | null;
  fetchImpl?: typeof globalThis.fetch;
};

export type WebClient = { status: (signal?: AbortSignal) => Promise<WebStatus> };

function isNetworkDown(error: unknown): boolean {
  if (error && typeof error === "object") {
    const err = error as Record<string, unknown>;
    const cause = err.cause as Record<string, unknown> | undefined;
    const code = cause?.code ?? err.code;
    return (
      code === "ECONNREFUSED" ||
      code === "ECONNRESET" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      err.name === "TimeoutError" ||
      error instanceof TypeError
    );
  }
  return false;
}

// Verbo supervises the loopback service. Search, normalization and pagination belong to Alo.
export function createWebClient(options: WebClientOptions): WebClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = parseWebBaseUrl(options.baseUrl ?? process.env.VERBO_WEB_BASE_URL ?? DEFAULT_WEB_BASE_URL);

  function getToken(): string | null {
    if (options.token) return options.token;
    if (options.readToken) return options.readToken();
    return null;
  }

  async function status(signal?: AbortSignal): Promise<WebStatus> {
    const token = getToken();
    if (!token) {
      return {
        ok: false,
        code: "unauthorized",
        detail: "Web token is not available.",
      };
    }

    try {
      const response = await fetchImpl(`${baseUrl}/v1/health`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(2000),
      });

      if (response.status === 401) {
        return {
          ok: false,
          code: "unauthorized",
          detail: "Web service rejected authorization token.",
        };
      }
      if (response.status === 403) {
        return {
          ok: false,
          code: "unauthorized",
          detail: "Web service rejected request origin.",
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "incompatible",
          detail: `Web service returned HTTP ${response.status}.`,
        };
      }

      const body = (await response.json()) as Record<string, unknown>;
      if (
        body?.identity === WEB_IDENTITY &&
        body?.apiVersion === WEB_API_VERSION &&
        typeof body?.instanceId === "string" &&
        body.instanceId.length >= 16 &&
        body.instanceId.length <= 128 &&
        typeof body?.ready === "boolean" &&
        Array.isArray(body?.engines)
      ) {
        return {
          ok: true,
          identity: WEB_IDENTITY,
          apiVersion: WEB_API_VERSION,
          instanceId: body.instanceId,
          ready: body.ready,
          engines: body.engines as EngineId[],
          detail: typeof body.detail === "string" ? body.detail : undefined,
        };
      }

      return {
        ok: false,
        code: "incompatible",
        detail: "Web service returned incompatible identity or version.",
      };
    } catch (error) {
      if (isNetworkDown(error)) {
        return {
          ok: false,
          code: "offline",
          detail: "Web search service is offline.",
        };
      }
      return {
        ok: false,
        code: "bad_response",
        detail: error instanceof Error ? error.message : "Failed to query web service.",
      };
    }
  }

  return { status };
}

let lazyClient: WebClient | undefined;

export function webClient(): WebClient {
  return (lazyClient ??= createWebClient({ readToken: readWebToken }));
}

export function resetWebClient(): void {
  lazyClient = undefined;
}

import { createHash } from "node:crypto";
import type { WebServiceBinding } from "../alo/contracts";
import { DEFAULT_WEB_BASE_URL, WEB_API_VERSION, type WebStatus } from "../../shared/web";
import type { WebSettings } from "../../shared/web-settings";
import type { ServiceView } from "../services/service-manager";

export type WebBindingResolution = { ok: true; binding: WebServiceBinding } | { ok: false; code: WebBindingFailureCode; summary: string };

export type WebBindingFailureCode =
  "web_stopped" | "web_unavailable" | "web_offline" | "web_unauthorized" | "web_incompatible" | "web_not_ready" | "cancelled";

/** Trusted, main-owned: acquires readiness lazily for an admitted web action. Never serialized to Alo. */
export type ResolveWebBinding = (signal?: AbortSignal) => Promise<WebBindingResolution>;

/** Stable digest of the validated owner settings that shape a search. */
export function webSettingsVersion(settings: WebSettings): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        engines: settings.engines,
        pageSize: settings.pageSize,
        maxSnippetChars: settings.maxSnippetChars,
        timeoutMs: settings.timeoutMs,
        ...(settings.crossrefFallback ? { crossrefFallback: true } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

const fail = (code: WebBindingFailureCode, summary: string): WebBindingResolution => ({ ok: false, code, summary });

/** Resolve the abort promise without leaking a listener once the race settles. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | "aborted"> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve("aborted");
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createWebBindingResolver(deps: {
  /** Shared concurrent start through the service manager/supervisor; suppression is honoured by the owner. */
  ensureWeb: () => Promise<ServiceView>;
  /** Authenticated GET /v1/health on the validated loopback base URL. */
  status: (signal?: AbortSignal) => Promise<WebStatus>;
  loadSettings: () => WebSettings;
  tokenPath: () => string;
  baseUrl?: string | (() => string);
}): ResolveWebBinding {
  return async (signal) => {
    if (signal?.aborted) return fail("cancelled", "The turn was cancelled before web search started.");
    let service: ServiceView | "aborted";
    try {
      service = await untilAborted(deps.ensureWeb(), signal);
    } catch {
      return fail("web_unavailable", "Web search could not be started.");
    }
    // A cancelled waiter stops waiting only; the shared start (and any request using it) continues.
    if (service === "aborted" || signal?.aborted) return fail("cancelled", "The turn was cancelled while web search was starting.");
    if (service.suppressed || service.state === "stopped")
      return fail("web_stopped", "Web search is stopped. Start it from the service controls to search.");
    if (service.state !== "ready") return fail("web_unavailable", service.error ?? service.detail ?? "Web search is not available.");

    let status: WebStatus | "aborted";
    try {
      status = await untilAborted(deps.status(signal), signal);
    } catch {
      return fail("web_offline", "Web search service did not answer its health check.");
    }
    if (status === "aborted" || signal?.aborted) return fail("cancelled", "The turn was cancelled while web search was being verified.");
    if (!status.ok) {
      if (status.code === "offline") return fail("web_offline", "Web search service is offline.");
      if (status.code === "unauthorized") return fail("web_unauthorized", "Web search service rejected the trusted token.");
      return fail("web_incompatible", "Web search service is incompatible (it must report a service instance identity).");
    }
    if (!status.ready) return fail("web_not_ready", status.detail ?? "Web search service is still initializing.");

    const settings = deps.loadSettings();
    return {
      ok: true,
      binding: {
        baseUrl: typeof deps.baseUrl === "function" ? deps.baseUrl() : (deps.baseUrl ?? DEFAULT_WEB_BASE_URL),
        apiVersion: WEB_API_VERSION,
        serviceInstanceId: status.instanceId,
        tokenPath: deps.tokenPath(),
        settingsVersion: webSettingsVersion(settings),
        settings: {
          engines: [...settings.engines],
          timeoutMs: settings.timeoutMs,
          ...(settings.crossrefFallback ? { crossrefFallback: true } : {}),
        },
      },
    };
  };
}

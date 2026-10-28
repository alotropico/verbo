import { DEFAULT_WEB_BASE_URL, parseWebBaseUrl } from "../../shared/web";
import { serviceManager } from "../services/service-host";
import { createWebBindingResolver, type ResolveWebBinding } from "./binding";
import { webClient } from "./client";
import { loadWebSettings } from "./settings-store";
import { webTokenPath } from "./token-path";

/**
 * Production composition: readiness comes from the main-owned service manager/supervisor (shared
 * on-demand start, explicit-stop suppression) plus an authenticated health check — never from a token
 * file existing. The runner receives only this function; Alo receives only the validated binding.
 */
export function productionWebBindingResolver(appPath: string): ResolveWebBinding {
  return createWebBindingResolver({
    ensureWeb: async () => (await serviceManager(appPath)).ensureWeb(),
    status: (signal) => webClient().status(signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000)),
    loadSettings: loadWebSettings,
    tokenPath: webTokenPath,
    baseUrl: () => parseWebBaseUrl(process.env.VERBO_WEB_BASE_URL ?? DEFAULT_WEB_BASE_URL),
  });
}

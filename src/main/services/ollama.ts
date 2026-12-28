import { inferenceRoles, OLLAMA_BASE_URL } from "../../shared/config";
import type { ChatMessage } from "../../shared/chat-ipc";
import type { ChatSettings } from "../../shared/config";
import { ollamaRequestGate } from "../runtime/ollama-gate";
import { BACKGROUND_REQUEST_PRIORITY } from "../runtime/request-gate";
import { ollamaOptions } from "./ollama-options";

export type OllamaStatus =
  | { ok: true; version?: string; models: string[] }
  | { ok: false; error: string; models?: string[] };

export async function fetchOllamaStatus(
  timeoutMs = 3000,
): Promise<OllamaStatus> {
  try {
    const versionRes = await fetch(`${OLLAMA_BASE_URL}/api/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!versionRes.ok) {
      return { ok: false, error: `Ollama version HTTP ${versionRes.status}` };
    }
    const versionJson = (await versionRes.json()) as { version?: string };
    const tagsRes = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const tagsJson = tagsRes.ok
      ? ((await tagsRes.json()) as { models?: { name: string }[] })
      : { models: [] };
    const models = (tagsJson.models ?? []).map((m) => m.name);
    return { ok: true, version: versionJson.version, models };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Ollama unreachable";
    return { ok: false, error: message };
  }
}

/** Report model residency, not GPU utilization. Missing metrics must never imply CPU fallback. */
export async function modelGpuPercent(model: string): Promise<number | "idle" | undefined> {
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/ps`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return;
    const { models } = (await response.json()) as {
      models?: { name?: string; model?: string; size?: number; size_vram?: number }[];
    };
    if (!Array.isArray(models)) return;
    const tag = model.split("/").at(-1)?.includes(":") ? model : model + ":latest";
    const loaded = models.find((entry) => [entry.name, entry.model].some((name) => name === model || name === tag));
    if (!loaded) return "idle";
    const { size, size_vram: gpu } = loaded;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
        typeof gpu !== "number" || !Number.isSafeInteger(gpu) || gpu < 0) return;
    if (gpu >= size) return 100;
    return gpu === 0 ? 0 : Math.max(1, Math.min(99, Math.round(100 * gpu / size)));
  } catch {
    return undefined;
  }
}

export type OllamaChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type StreamHandlers = {
  onDelta: (text: string) => void;
  onDone: () => void;
  onError: (message: string) => void;
};

export async function completeOllamaChat(
  messages: OllamaChatMessage[],
  settings: ChatSettings,
  signal?: AbortSignal,
  onCompletion?: (chunk: unknown) => void,
): Promise<string> {
  const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: settings.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      think: settings.think,
      keep_alive: settings.keepAlive,
      options: ollamaOptions(settings),
    }),
    signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Ollama chat failed (${response.status}): ${text || response.statusText}`,
    );
  }

  const json = (await response.json()) as {
    message?: { content?: string };
    error?: string;
  };
  if (json.error) {
    throw new Error(json.error);
  }
  onCompletion?.(json);
  return json.message?.content ?? "";
}

const preloads = new Map<string, Promise<void>>();

/** Load the routing profile without a prompt, generated tokens or a change to the idle timeout. */
export async function preloadDecisionModel(settings: ChatSettings): Promise<void> {
  if (/^0(?:\.0+)?(?:ns|us|µs|ms|s|m|h)?$/u.test(settings.keepAlive.trim())) return;
  const profile = { ...settings, ...inferenceRoles(settings).decision };
  // Startup, focus and the welcome screen can discover the same cold model.
  const key = JSON.stringify([profile.model, profile.numCtx, profile.keepAlive]);
  const existing = preloads.get(key);
  if (existing) return existing;
  const signal = AbortSignal.timeout(30_000);
  const pending = ollamaRequestGate.schedule(
    BACKGROUND_REQUEST_PRIORITY,
    async () => { await completeOllamaChat([], profile, signal); },
    signal,
  ).finally(() => { preloads.delete(key); });
  preloads.set(key, pending);
  return pending;
}

export async function streamOllamaChat(
  messages: ChatMessage[],
  settings: ChatSettings,
  signal: AbortSignal,
  handlers: StreamHandlers,
): Promise<void> {
  const body = {
    model: settings.model,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
    stream: true,
    think: settings.think,
    keep_alive: settings.keepAlive,
    options: {
      temperature: settings.temperature,
      num_ctx: settings.numCtx,
    },
  };

  const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    handlers.onError(
      `Ollama chat failed (${response.status}): ${text || response.statusText}`,
    );
    return;
  }

  if (!response.body) {
    handlers.onError("Ollama returned an empty stream.");
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let chunk: {
          message?: { content?: string };
          done?: boolean;
          error?: string;
        };
        try {
          chunk = JSON.parse(trimmed) as typeof chunk;
        } catch {
          continue;
        }
        if (chunk.error) {
          handlers.onError(chunk.error);
          return;
        }
        if (chunk.message?.content) {
          full += chunk.message.content;
          handlers.onDelta(full);
        }
        if (chunk.done) {
          handlers.onDone();
          return;
        }
      }
    }
    handlers.onDone();
  } catch (error) {
    if (signal.aborted) return;
    handlers.onError(error instanceof Error ? error.message : "Stream failed");
  } finally {
    reader.releaseLock();
  }
}

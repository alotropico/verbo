import { OLLAMA_BASE_URL } from "../../shared/config";
import type { ChatSettings } from "../../shared/config";
import { PERMANENT_OLLAMA_TOOLS, type OllamaTool, type OllamaWireMessage } from "../runtime/ollama-wire";
import { ollamaOptions } from "./ollama-options";
import { beginModelExchange } from "../runtime/model-exchange";

export class OllamaChatError extends Error {
  readonly code: "model_tool_call_parse" | "model_provider_error";
  readonly summary: string;

  constructor(message: string) {
    super(message);
    this.name = "OllamaChatError";
    this.code = /XML syntax error/i.test(message) ? "model_tool_call_parse" : "model_provider_error";
    this.summary =
      this.code === "model_tool_call_parse"
        ? "The model provider could not decode a tool call. Existing receipts are retained; the failed generation was not retried."
        : "The model provider rejected the generation. Existing receipts are retained; the failed generation was not retried.";
  }
}

function abortError(): Error {
  const error = new Error("The turn was cancelled.");
  error.name = "AbortError";
  return error;
}

export type OllamaInvocationOptions = {
  tools?: boolean;
  toolDefinitions?: OllamaTool[];
  format?: Record<string, unknown>;
  deadlineMs?: number;
  onCompletion?: (chunk: unknown) => void;
};

export function ollamaChatBody(
  messages: readonly OllamaWireMessage[],
  settings: ChatSettings,
  invocation: OllamaInvocationOptions = {},
): {
  model: string;
  messages: readonly OllamaWireMessage[];
  tools?: OllamaTool[];
  format?: Record<string, unknown>;
  stream: true;
  think: boolean;
  keep_alive: string;
  options: { temperature: number; num_ctx: number };
} {
  return {
    model: settings.model,
    messages,
    ...(invocation.tools === false ? {} : { tools: invocation.toolDefinitions ?? PERMANENT_OLLAMA_TOOLS }),
    ...(invocation.format ? { format: invocation.format } : {}),
    stream: true as const,
    think: settings.think,
    keep_alive: settings.keepAlive,
    options: ollamaOptions(settings),
  };
}

export async function streamOllamaTurn(
  messages: readonly OllamaWireMessage[],
  settings: ChatSettings,
  signal: AbortSignal,
  onText: (snapshot: string) => void,
  invocation: OllamaInvocationOptions = {},
): Promise<unknown[]> {
  if (signal.aborted) throw abortError();
  const callerSignal = signal;
  const timeoutSignal = AbortSignal.timeout(invocation.deadlineMs ?? 120_000);
  signal = AbortSignal.any([callerSignal, timeoutSignal]);
  const body = JSON.stringify(ollamaChatBody(messages, settings, invocation));
  const exchange = beginModelExchange(body);
  let failure: unknown;
  try {
    // One budgeted inference means one generation request, including provider/parser failures.
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal,
    });
    exchange?.http(response.status);

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      exchange?.chunk({ error: text || response.statusText });
      throw new OllamaChatError(`Ollama chat failed (${response.status}): ${text || response.statusText}`);
    }
    if (!response.body) throw new Error("Ollama returned an empty stream.");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    const chunks: unknown[] = [];

    const consume = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      let chunk: unknown;
      try {
        chunk = JSON.parse(trimmed) as unknown;
      } catch {
        chunks.push({ parseError: true, raw: trimmed });
        exchange?.chunk(chunks.at(-1));
        return false;
      }
      chunks.push(chunk);
      exchange?.chunk(chunk);
      if (typeof chunk === "object" && chunk !== null && "error" in chunk && typeof chunk.error === "string")
        throw new OllamaChatError(chunk.error);
      const message =
        typeof chunk === "object" && chunk !== null && "message" in chunk && typeof chunk.message === "object" && chunk.message !== null
          ? chunk.message
          : undefined;
      if (message && "content" in message && typeof message.content === "string" && message.content) {
        content += message.content;
        onText(content);
      }
      if (typeof chunk === "object" && chunk !== null && "done" in chunk && chunk.done === true) {
        invocation.onCompletion?.(chunk);
        return true;
      }
      return false;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) if (consume(line)) return chunks;
      }
      // EOF is a framing boundary too. Decode any pending UTF-8 bytes exactly once.
      consume(buffer + decoder.decode());
      return chunks;
    } catch (error) {
      if (signal.aborted) throw abortError();
      throw error instanceof Error ? error : new Error("Stream failed");
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const timedOut =
      (timeoutSignal.aborted && !callerSignal.aborted) ||
      (callerSignal.aborted && callerSignal.reason instanceof DOMException && callerSignal.reason.name === "TimeoutError");
    exchange?.finish(failure, signal.aborted && !timedOut, timedOut);
  }
}

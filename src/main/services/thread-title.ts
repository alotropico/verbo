import { inferenceRoles, type ChatSettings } from "../../shared/config";
import {
  TITLE_SYSTEM_PROMPT,
  chatPlaceholderTitle,
  sanitizeGeneratedTitle,
  titleFromTask,
} from "../../shared/thread-title";
import { completeOllamaChat } from "./ollama";
import { firstTurnTitle } from "../runtime/turn-session";
import { ollamaRequestGate } from "../runtime/ollama-gate";
import { BACKGROUND_REQUEST_PRIORITY } from "../runtime/request-gate";
import { routeUtterance } from "../../shared/local-commands";
import { randomUUID } from "node:crypto";
import type { TokenUsage } from "../../shared/token-usage";
import { generationLength, promptEstimate, tokenUsage } from "../runtime/token-usage";
import { inferenceMeasurements } from "../runtime/prompt-eval";

export type TitleSourceMessage = {
  role: "user" | "assistant";
  content: string;
};

/** Prefer an existing foreground decision over a competing generation on the same model. */
export async function generateInitialThreadTitle(
  threadId: string,
  messages: TitleSourceMessage[],
  settings: ChatSettings,
  onUsage?: (usage: TokenUsage) => void,
): Promise<string> {
  const first = messages.find((message) => message.role === "user")?.content.trim();
  if (first && routeUtterance(first).kind === "model") {
    const hint = await firstTurnTitle(threadId, first);
    const title = hint && titleFromTask(hint);
    if (title) return title;
  }
  return generateThreadTitle(threadId, messages, settings, onUsage);
}

export async function generateThreadTitle(
  threadId: string,
  messages: TitleSourceMessage[],
  settings: ChatSettings,
  onUsage?: (usage: TokenUsage) => void,
): Promise<string> {
  const fallback = chatPlaceholderTitle(threadId);
  const userText = messages
    .find((message) => message.role === "user")
    ?.content.trim();
  if (!userText || routeUtterance(userText).kind !== "model") return fallback;

  // A different title context can evict the model just preloaded for routing.
  settings = { ...settings, think: false, temperature: 0.2, numCtx: inferenceRoles(settings).decision!.numCtx };
  let signal: AbortSignal | undefined;
  const measurement = inferenceMeasurements.begin({
    threadId,
    invocationId: randomUUID(),
    agentId: "title",
    work: "background",
    model: settings.model,
    numCtx: settings.numCtx,
  });
  const prompt = [
    { role: "system" as const, content: TITLE_SYSTEM_PROMPT },
    { role: "user" as const, content: userText.slice(0, 4000) },
  ];
  let completion: unknown;
  try {
    const raw = await ollamaRequestGate.schedule(
      BACKGROUND_REQUEST_PRIORITY,
      () => {
        signal = AbortSignal.timeout(20_000);
        measurement.start();
        return completeOllamaChat(prompt, settings, signal, (chunk) => {
          completion = chunk;
          measurement.complete(chunk);
        });
      },
    );
    measurement.finish();
    if (onUsage) {
      const counts = completion as { prompt_eval_count?: number; eval_count?: number } | undefined;
      const usage = tokenUsage({ prompt: counts?.prompt_eval_count, generated: counts?.eval_count },
        promptEstimate({ messages: prompt }), generationLength(completion) || raw.length);
      try { onUsage(usage); } catch { /* A deleted chat or storage error must not change title generation. */ }
    }
    return sanitizeGeneratedTitle(raw) ?? fallback;
  } catch (error) {
    measurement.finish(error, signal?.aborted);
    return fallback;
  }
}

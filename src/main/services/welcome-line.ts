import { randomUUID } from "node:crypto";
import { inferenceRoles, type ChatSettings } from "../../shared/config";
import type { WelcomeLineRequest } from "../../shared/storage-ipc";
import { completeOllamaChat } from "./ollama";
import { subscribeTurnEvents } from "../runtime/turn-session";
import { ollamaRequestGate } from "../runtime/ollama-gate";
import { BACKGROUND_REQUEST_PRIORITY } from "../runtime/request-gate";
import { inferenceMeasurements } from "../runtime/prompt-eval";

export const WELCOME_LINE_LIMIT = 140;

const WELCOME_LINE_SYSTEM_PROMPT = [
  "Write one short grammatical sentence.",
  "Finish the thought, then end with a period.",
  `Stay under ${WELCOME_LINE_LIMIT} characters by using fewer words, not by stopping mid-sentence.`,
  "Do not mention a date, a character count, or these instructions.",
  "Output only the sentence.",
].join(" ");

export function welcomeLinePrompt({
  verb,
  modifier,
}: WelcomeLineRequest): string {
  return [
    `Heading: "${verb} ${modifier}."`,
    "Write the one sentence that belongs under that heading.",
    "Do not repeat the heading or reuse either of its words in the sentence.",
    "End with a period.",
  ].join(" ");
}

function rewriteWelcomeLinePrompt(draft: string): string {
  return [
    "Rewrite this as one shorter grammatical sentence with the same idea.",
    "Say fewer words so the sentence finishes on its own.",
    `Stay under ${WELCOME_LINE_LIMIT} characters.`,
    "End with a period. Do not stop mid-word. Do not mention a date.",
    draft,
  ].join("\n");
}

export function cleanWelcomeLine(raw: string): string {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text =
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  text = text.replace(/^["'`]+|["'`]+$/g, "").trim();
  if (!text) return "";

  const finished = text.match(/^[^.!?]*[.!?]/);
  if (finished) {
    const sentence = finished[0].trim();
    if (sentence.length <= WELCOME_LINE_LIMIT) text = sentence;
  }

  text = text
    .replace(/[!?]+$/, "")
    .replace(/[,:;]+$/, "")
    .trim();
  if (!text) return "";
  if (!text.endsWith(".")) text = `${text}.`;
  return text;
}

async function requestWelcomeLine(
  user: string,
  settings: ChatSettings,
  signal: AbortSignal,
  invocationId: string,
): Promise<string> {
  const measurement = inferenceMeasurements.begin({
    invocationId,
    agentId: "welcome",
    work: "background",
    model: settings.model,
    numCtx: settings.numCtx,
  });
  try {
    const raw = await ollamaRequestGate.schedule(
      BACKGROUND_REQUEST_PRIORITY,
      () => {
        measurement.start();
        return completeOllamaChat(
          [
            { role: "system", content: WELCOME_LINE_SYSTEM_PROMPT },
            { role: "user", content: user },
          ],
          {
            ...settings,
            think: false,
          },
          signal,
          measurement.complete,
        );
      },
      signal,
    );
    measurement.finish();
    return cleanWelcomeLine(raw);
  } catch (error) {
    measurement.finish(error, signal.aborted);
    throw error;
  }
}

export async function generateWelcomeLine(
  subject: WelcomeLineRequest,
  settings: ChatSettings,
): Promise<string> {
  // The welcome line is no longer visible when a foreground turn starts.
  // Cancel both queued and in-flight work, including any rewrite.
  const cancelled = new AbortController();
  const unsubscribe = subscribeTurnEvents((_id, event) => {
    if (event.type === "turn_identity") cancelled.abort();
  });
  try {
    // The welcome line and first turn should share one resident model.
    settings = { ...settings, think: false, numCtx: inferenceRoles(settings).decision!.numCtx };
    const invocationId = randomUUID();
    const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(60_000)]);
    const first = await requestWelcomeLine(
      welcomeLinePrompt(subject),
      settings,
      signal,
      invocationId,
    );
    if (first.endsWith(".") && first.length <= WELCOME_LINE_LIMIT) return first;
    const second = await requestWelcomeLine(
      rewriteWelcomeLinePrompt(first),
      settings,
      signal,
      invocationId,
    );
    return second.endsWith(".") && second.length <= WELCOME_LINE_LIMIT
      ? second
      : "";
  } catch {
    return "";
  } finally {
    unsubscribe();
  }
}

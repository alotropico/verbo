import type { TokenUsage } from "../../shared/token-usage";
import { estimateTokens, estimateTokensFromLength } from "../../shared/token-estimate";

function count(n: unknown): number | undefined {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

// Only lengths and counters are needed, even when diagnostic payloads are capped.
export function generationLength(chunk: unknown): number {
  if (!chunk || typeof chunk !== "object" || !("message" in chunk)) return 0;
  const message = chunk.message as { content?: unknown; thinking?: unknown; tool_calls?: unknown };
  return (
    (typeof message?.content === "string" ? message.content.length : 0) +
    (typeof message?.thinking === "string" ? message.thinking.length : 0) +
    (Array.isArray(message?.tool_calls) && message.tool_calls.length ? JSON.stringify(message.tool_calls).length : 0)
  );
}

export function promptEstimate(request: Record<string, unknown>): number {
  // Encoded image bytes are not text tokens.
  const { messages, tools, format } = request;
  return estimateTokens(
    JSON.stringify({ messages, tools, format }, (key, value) => (key === "images" && Array.isArray(value) ? undefined : value)),
  );
}

export function tokenUsage(
  reported: { prompt?: unknown; generated?: unknown; total?: unknown },
  inputEstimate: number,
  outputCharacters: number,
): TokenUsage {
  const total = count(reported.total);
  let input = count(reported.prompt);
  let output = count(reported.generated);
  const outputEstimate = estimateTokensFromLength(outputCharacters);
  if (total !== undefined) {
    // Some CLIs report cached input only in the total. Never add caches or
    // reasoning to a total that already includes them.
    if (output !== undefined && total >= output) input = total - output;
    else if (input !== undefined && total >= input) output = total - input;
    else if (input === undefined && output === undefined) {
      const weight = inputEstimate + outputEstimate;
      const split = weight ? Math.round((total * inputEstimate) / weight) : total;
      return { input: split, output: total - split, estimatedInput: true, estimatedOutput: true, estimatedTotal: false };
    }
  }
  return {
    input: input ?? inputEstimate,
    output: output ?? outputEstimate,
    estimatedInput: input === undefined,
    estimatedOutput: output === undefined,
    estimatedTotal: input === undefined || output === undefined,
  };
}

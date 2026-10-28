import { estimateTokens } from "../../../shared/token-estimate";
import type { ContextSource } from "../cts";
import type { ContextMessage } from "../../runtime/context-builder";

export const MAX_ROLE_MEMORY_TOKENS = 512;
export const MAX_HISTORY_EXCERPTS = 4;
export const MAX_EXCERPT_CHARS = 2000;
export const MAX_RESPONDER_HISTORY_RECORDS = 4;
export const MAX_RESPONDER_HISTORY_TOKENS = 1024;
export const MAX_SYNTHESIS_GROUNDING_CHARS = 6000;

export type RoleMemoryProjection = {
  notes: string[];
  omittedCount: number;
  totalTokens: number;
};

export function projectRoleMemory(dataSources: readonly ContextSource[], maxTokens: number = MAX_ROLE_MEMORY_TOKENS): RoleMemoryProjection {
  const notes = dataSources
    .filter((s) => s.kind === "data")
    .flatMap((s) =>
      s.text
        .split("\n")
        .map((t) => t.trim())
        .filter(Boolean),
    );

  const unique = [...new Set(notes)];
  const kept: string[] = [];
  let tokenSum = 0;
  let omitted = 0;

  for (const note of unique) {
    const cost = estimateTokens(note) + 2;
    if (tokenSum + cost <= maxTokens) {
      kept.push(note);
      tokenSum += cost;
    } else {
      omitted += 1;
    }
  }

  return {
    notes: kept,
    omittedCount: omitted,
    totalTokens: tokenSum,
  };
}

export function projectResponderHistory(
  history: readonly ContextMessage[],
  maxRecords: number = MAX_RESPONDER_HISTORY_RECORDS,
  maxTokens: number = MAX_RESPONDER_HISTORY_TOKENS,
): { history: ContextMessage[]; omittedCount: number } {
  const candidates = history.slice(-maxRecords);
  const kept: ContextMessage[] = [];
  let tokens = 0;
  let omitted = history.length - candidates.length;

  // Newest first: when the token cap bites, the most recent exchange is the one that must survive.
  for (const msg of [...candidates].reverse()) {
    const cost = estimateTokens(msg.content) + 4;
    if (tokens + cost <= maxTokens) {
      kept.unshift(msg);
      tokens += cost;
    } else {
      omitted += 1;
    }
  }

  return {
    history: kept,
    omittedCount: omitted,
  };
}

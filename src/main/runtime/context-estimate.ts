import { rolePrompt } from "../agents/role-prompts";
import type { DatabaseSync } from "node:sqlite";
import type { ChatMessage } from "../../shared/chat-ipc";
import type { ContextMeters, MemorySnapshot, MemoryUsage } from "../../shared/memory";
import { expandHistoryWithTurnEvents } from "../db/turn-events";
import { aloDataAsync } from "../alo/data-client";
import { buildTurnContext, contextTokens } from "./context-builder";
import { IMMUTABLE_AGENT_INSTRUCTIONS } from "../agents/profiles";
import type { AgentId } from "../../shared/workflows";
import type { InferenceMeasurement } from "../../shared/inference-metrics";

function textFromStored(contentJson: string): string {
  try {
    const parsed = JSON.parse(contentJson) as {
      content?: unknown;
    };
    if (typeof parsed.content === "string") return parsed.content;
    if (!Array.isArray(parsed.content)) return "";
    return parsed.content
      .flatMap((part) => {
        if (
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          return [part.text];
        }
        return [];
      })
      .join("\n");
  } catch {
    return "";
  }
}

export function historyForThread(database: DatabaseSync, threadId: string | undefined): ChatMessage[] {
  if (!threadId) return [];
  const rows = database
    .prepare(
      `SELECT id, parent_id, role, content_json FROM messages
       WHERE thread_id = ? AND role IN ('user', 'assistant')
       ORDER BY created_at ASC`,
    )
    .all(threadId) as {
    id: string;
    parent_id: string | null;
    role: "user" | "assistant";
    content_json: string;
  }[];
  const head = database.prepare("SELECT head_id FROM threads WHERE id=?").get(threadId)?.head_id;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chain: typeof rows = [];
  const seen = new Set<string>();
  let current = byId.get(typeof head === "string" ? head : (rows.at(-1)?.id ?? ""));
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return chain.reverse().map((row) => ({
    id: row.id,
    role: row.role,
    content: textFromStored(row.content_json),
  }));
}

export async function estimateContextMeters(input: {
  database: DatabaseSync;
  threadId?: string;
  numCtx: number;
  lastInference?: InferenceMeasurement | null;
  audience?: AgentId;
}): Promise<ContextMeters> {
  const audience = input.audience ?? "conversational";
  // Preserve ordering: the first read may initialize a new isolated owner profile.
  const usage = await aloDataAsync<MemoryUsage>("memory.store", { operation: "usage", args: { audience } });
  const snapshot = await aloDataAsync<MemorySnapshot>("memory.snapshot", { threadId: input.threadId, audience });
  const history = expandHistoryWithTurnEvents(input.database, historyForThread(input.database, input.threadId));
  const built = buildTurnContext({
    history,
    userText: "",
    toolEvents: [],
    numCtx: input.numCtx,
    memory: snapshot,
    includeUser: false,
    instructions: [IMMUTABLE_AGENT_INSTRUCTIONS, rolePrompt(audience), ...snapshot.alwaysGlobal, ...snapshot.alwaysThread].join("\n\n"),
  });
  const contextTokensUsed = built.ok ? contextTokens(built.messages) : input.numCtx;
  return {
    memoryTokens: usage.tokens,
    memoryBudget: usage.budget,
    contextTokens: contextTokensUsed,
    contextWindow: input.numCtx,
    lastInference: input.lastInference ?? null,
  };
}

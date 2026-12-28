import type { DatabaseSync } from "node:sqlite";
import type { ChatMetadata, ModelUsage, TokenUsage } from "../../shared/token-usage";
import type { ModelExchange } from "../../shared/model-exchange";
import { LEGACY_MODEL_LABELS } from "../../shared/models";
import { chatPlaceholderTitle } from "../../shared/thread-title";
import { generationLength, promptEstimate, tokenUsage } from "../runtime/token-usage";

type UsageEntry = {
  id: string;
  threadId: string;
  messageId?: string;
  model: string;
  remoteFamily?: string;
  usage: TokenUsage;
};

// One immutable entry per inference, not per chat turn or stream chunk.
// A null message ID identifies a separate background title generation.
export function saveTokenUsage(db: DatabaseSync, entry: UsageEntry): void {
  db.prepare(
    `INSERT INTO thread_token_usage(id,thread_id,message_id,model,family,input,output,estimated_input,estimated_output,estimated_total)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
  ).run(
    entry.id,
    entry.threadId,
    entry.messageId ?? null,
    entry.model,
    entry.remoteFamily ?? null,
    entry.usage.input,
    entry.usage.output,
    Number(entry.usage.estimatedInput),
    Number(entry.usage.estimatedOutput),
    Number(entry.usage.estimatedTotal),
  );
}

// Recover what survives from pre-migration chats only when inspected. Existing
// entries skip the large diagnostic payloads and survive diagnostic expiry.
function importRetainedUsage(db: DatabaseSync, threadId: string): void {
  const rows = db.prepare(`SELECT e.id,e.message_id,e.payload_json FROM messages m
    JOIN turn_events e ON e.message_id=m.id AND e.thread_id=m.thread_id
    WHERE m.thread_id=? AND m.role='assistant' AND e.kind='model_exchange'
      AND NOT EXISTS(SELECT 1 FROM thread_token_usage u WHERE u.id=e.id)`);
  for (const row of rows.iterate(threadId)) {
    let exchange: ModelExchange;
    try {
      exchange = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const metrics = exchange?.metrics;
    if (!metrics || exchange.status === "running") continue;
    const output =
      metrics.generatedTokens == null && Array.isArray(exchange.response)
        ? exchange.response.reduce<number>((n, chunk) => n + generationLength(chunk), 0)
        : 0;
    if (metrics.generatedTokens == null && !output && exchange.capture !== "full") continue;
    if (exchange.status !== "completed" && metrics.generatedTokens == null && !output) continue;
    const estimate = metrics.estimatedPromptTokens || (exchange.request ? promptEstimate(exchange.request) : 0);
    if (!Number.isSafeInteger(estimate) || estimate < 0 || (!estimate && metrics.promptTokens == null)) continue;
    const model = exchange.effectiveSettings?.model ?? exchange.configuredSettings?.model ?? exchange.request?.model ?? "Unknown model";
    if (typeof model !== "string" || (exchange.remoteFamily != null && typeof exchange.remoteFamily !== "string")) continue;
    let family = exchange.remoteFamily;
    if (!family && exchange.request?.fallbackReason) family = LEGACY_MODEL_LABELS.grokFamily;
    if (
      !family &&
      exchange.agent?.purpose === "coding" &&
      db.prepare("SELECT ? GLOB ? AS matches").get(model, LEGACY_MODEL_LABELS.solPattern)?.matches
    ) {
      family = LEGACY_MODEL_LABELS.solFamily;
    }
    saveTokenUsage(db, {
      id: String(row.id),
      threadId,
      messageId: String(row.message_id),
      model,
      remoteFamily: family,
      usage: tokenUsage({ prompt: metrics.promptTokens, generated: metrics.generatedTokens }, estimate, output),
    });
  }
}

export function readChatMetadata(db: DatabaseSync, threadId: string): ChatMetadata {
  const chat = db.prepare("SELECT title,created_at FROM threads WHERE id=?").get(threadId);
  if (!chat) throw new Error("Chat no longer available.");
  importRetainedUsage(db, threadId);
  const counts = db
    .prepare(
      `SELECT count(*) AS messages, count(*) FILTER(WHERE role='assistant') AS replies,
    count(*) FILTER(WHERE role='assistant' AND EXISTS(
      SELECT 1 FROM thread_token_usage u WHERE u.thread_id=m.thread_id AND u.message_id=m.id)) AS tracked
    FROM messages m WHERE thread_id=? AND role IN ('user','assistant')`,
    )
    .get(threadId)!;
  const models = db
    .prepare(
      `SELECT model,family,count(*) AS calls,count(*) FILTER(WHERE message_id IS NULL) AS titles,
    sum(input) AS input,sum(output) AS output,max(estimated_input) AS ei,max(estimated_output) AS eo,max(estimated_total) AS et
    FROM thread_token_usage WHERE thread_id=? GROUP BY model,family ORDER BY sum(input + output) DESC,model`,
    )
    .all(threadId)
    .map((row): ModelUsage => ({
      model: String(row.model),
      ...(row.family ? { remoteFamily: String(row.family) } : {}),
      calls: Number(row.calls),
      titleCalls: Number(row.titles),
      input: Number(row.input),
      output: Number(row.output),
      estimatedInput: Boolean(row.ei),
      estimatedOutput: Boolean(row.eo),
      estimatedTotal: Boolean(row.et),
    }));
  return {
    title: String(chat.title).trim() || chatPlaceholderTitle(threadId),
    createdAt: Number(chat.created_at),
    messages: Number(counts.messages),
    replies: Number(counts.replies),
    trackedReplies: Number(counts.tracked),
    models,
  };
}

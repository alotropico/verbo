import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { GOAL_MS, LATENCY_LIMITS, type ChatStats, type StatsRange, type TimingStats } from "../../shared/chat-stats";
import type { ExecutionTrace } from "../../shared/execution-trace";
import { classifyReply } from "./conversations";

function timing(samples: number[]): TimingStats {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  return {
    samples: n,
    median: n ? (samples[Math.floor((n - 1) / 2)] + samples[Math.floor(n / 2)]) / 2 : null,
    p95: n ? samples[Math.ceil(n * 0.95) - 1] : null,
    underGoal: samples.filter((ms) => ms < GOAL_MS).length,
  };
}

function valid(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0;
}

function duration(trace: ExecutionTrace): number | undefined {
  if (valid(trace.summary?.workMs)) return trace.summary.workMs;
  const { workStartedAt, resultReadyAt, approvalWaitMs = 0 } = trace.timing ?? {};
  if (!valid(workStartedAt) || !valid(resultReadyAt) || !valid(approvalWaitMs)) return;
  const ms = resultReadyAt - workStartedAt - approvalWaitMs;
  return valid(ms) ? ms : undefined;
}

function midnight(at: number, offset = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

// Only aggregates and a few slow reply references cross IPC. Do not load model
// exchanges, requests, attachments or user messages to populate this view.
export async function readChatStats(db: DatabaseSync, days: StatsRange, now = Date.now()): Promise<ChatStats> {
  const daily = Array.from({ length: days }, (_, i) => ({ date: midnight(now, i + 1 - days), replies: 0 }));
  const calendar = new Map(daily.map((day) => [day.date, day]));
  const threads = new Set<string>();
  const outcomes = { success: 0, warning: 0, error: 0, stopped: 0 };
  const totals: number[] = [];
  const stages = { Routing: [], "Workflow steps": [], "Tool calls": [] } as Record<string, number[]>;
  const distribution = Array<number>(LATENCY_LIMITS.length + 1).fill(0);
  const slowest: ChatStats["slowest"] = [];
  let replies = 0;
  let fallbacks = 0;
  let cursor = 0;
  const select = db.prepare(`
    SELECT m.rowid AS position, m.thread_id, m.created_at, m.status, m.content_json,
      EXISTS(SELECT 1 FROM turn_events e WHERE e.message_id=m.id AND e.thread_id=m.thread_id
        AND e.kind='model_fallback') AS fallback
    FROM messages m JOIN threads t ON t.id=m.thread_id
    WHERE m.rowid > ? AND m.role='assistant' AND m.created_at BETWEEN ? AND ?
      AND t.status IN ('regular','archived')
    ORDER BY m.rowid LIMIT 64`);
  for (;;) {
    const rows = select.all(cursor, daily[0].date, now);
    for (const row of rows) {
      cursor = Number(row.position);
      const at = Number(row.created_at);
      const threadId = String(row.thread_id);
      const day = calendar.get(midnight(at));
      if (day) day.replies++;
      threads.add(threadId);
      replies++;
      if (row.fallback) fallbacks++;

      let content: unknown;
      try {
        content = JSON.parse(String(row.content_json))?.content;
      } catch {
        outcomes.warning++;
        continue;
      }
      const status = String(row.status);
      const parts = Array.isArray(content) ? content : [];
      const trace: ExecutionTrace | undefined = parts.findLast((part) => part?.name === "execution-trace")?.data;
      const nodes = Array.isArray(trace?.nodes) ? trace.nodes : [];
      const reply = nodes.find((node) => node?.kind === "reply");
      if (
        status === "cancelled" ||
        status === "interrupted" ||
        reply?.outcome === "cancelled" ||
        reply?.reasonCode === "turn_interrupted"
      ) {
        outcomes.stopped++;
        continue;
      }
      const outcome = classifyReply(status, parts);
      outcomes[outcome]++;
      if (!trace || outcome === "error" || trace.readiness === "working" || trace.readiness === "reporting") continue;

      // Phase timings can overlap and there can be several calls per reply.
      for (const node of nodes) {
        if (!valid(node?.durationMs) || node.child || node.superseded || node.disposition !== "executed") continue;
        if (node.kind === "routing") stages.Routing.push(node.durationMs);
        if (node.kind === "step") stages["Workflow steps"].push(node.durationMs);
        if (node.kind === "call") stages["Tool calls"].push(node.durationMs);
      }
      const ms = duration(trace);
      if (ms === undefined) continue;
      totals.push(ms);
      const bucket = LATENCY_LIMITS.findIndex((limit) => ms < limit);
      distribution[bucket < 0 ? LATENCY_LIMITS.length : bucket]++;
      if (ms >= GOAL_MS && (slowest.length < 5 || ms > slowest[4].ms)) {
        slowest.push({ threadId, at, ms });
        slowest.sort((a, b) => b.ms - a.ms);
        slowest.length = Math.min(slowest.length, 5);
      }
    }
    if (rows.length < 64) break;
    // Yield between batches without leaving a read transaction open.
    await setImmediate();
  }
  return {
    replies,
    chats: threads.size,
    fallbacks,
    outcomes,
    daily,
    timing: timing(totals),
    distribution,
    slowest,
    stages: Object.entries(stages)
      .map(([label, samples]) => ({ label, timing: timing(samples) }))
      .filter((row) => row.timing.samples),
  };
}

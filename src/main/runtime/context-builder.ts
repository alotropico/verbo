import type { MemorySnapshot } from "../../shared/memory";
import type { ContextManifest, ContextSectionEstimate } from "../../shared/model-exchange";
import { estimateTokens } from "../services/history-trim";
import { CORE_INSTRUCTIONS } from "../agents/text/compat";
import { PERMANENT_OLLAMA_TOOLS } from "./ollama-wire";

export { CORE_INSTRUCTIONS };

export type ContextToolCall = {
  id: string;
  name: string;
  arguments: unknown;
};

export type ContextTextMessage = {
  role: "system" | "user";
  content: string;
};

export type ContextAssistantMessage = {
  role: "assistant";
  content: string;
  toolCalls?: ContextToolCall[];
};

export type ContextToolMessage = {
  role: "tool";
  toolName: string;
  content: string;
};

export type ContextMessage = (ContextTextMessage | ContextAssistantMessage | ContextToolMessage) & { messageId?: string };

export type TurnContextInput = {
  rendererSystem?: string;
  history: ContextMessage[];
  userText: string;
  toolEvents: ContextToolMessage[];
  numCtx: number;
  /** Frozen for the turn. On-demand text is not copied in; counts only. */
  memory?: MemorySnapshot;
  /** Meter preview omits the pending user message. Turns include it. */
  includeUser?: boolean;
  /** Trusted main-owned role instructions; rendererSystem is never used. */
  instructions?: string;
  tools?: boolean;
  /** Structured-output contract sent in the request `format` field (counted as wire overhead). */
  format?: Record<string, unknown>;
  /** Render automatic references against the history actually retained. */
  renderUserText?: (history: readonly ContextMessage[]) => string;
};

export function composeSystemPrompt(memory?: MemorySnapshot): string {
  if (
    !memory ||
    (memory.alwaysGlobal.length === 0 &&
      memory.alwaysThread.length === 0 &&
      memory.onDemandGlobalCount === 0 &&
      memory.onDemandThreadCount === 0)
  ) {
    return CORE_INSTRUCTIONS;
  }
  const lines = [CORE_INSTRUCTIONS, "", "Always-on memory:"];
  if (memory.alwaysGlobal.length === 0) lines.push("- none");
  for (const text of memory.alwaysGlobal) lines.push(`- ${text}`);
  if (memory.alwaysThread.length > 0) {
    lines.push("", "Thread notes:");
    for (const text of memory.alwaysThread) lines.push(`- ${text}`);
  }
  if (memory.onDemandGlobalCount > 0 || memory.onDemandThreadCount > 0) {
    lines.push(
      "",
      `On-demand memories available: ${memory.onDemandGlobalCount} global, ${memory.onDemandThreadCount} in this thread. Their text stays out until memory.list or memory.get returns it.`,
    );
  }
  return lines.join("\n");
}

/** What the inference request carries besides messages; the same options drive every fit decision. */
export type WireOptions = { tools?: boolean; format?: Record<string, unknown> };

let permanentToolTokens: number | undefined;
/** Estimated tokens of the wire `tools` array and `format` actually sent with a request. */
export function wireOverheadTokens(wire: WireOptions): number {
  let total = 0;
  if (wire.tools) {
    permanentToolTokens ??= estimateTokens(JSON.stringify(PERMANENT_OLLAMA_TOOLS));
    total += permanentToolTokens;
  }
  if (wire.format) total += estimateTokens(JSON.stringify(wire.format));
  return total;
}

export type TurnContext =
  | {
      ok: true;
      messages: ContextMessage[];
      removedCount: number;
      manifest: ContextManifest;
    }
  | {
      ok: false;
      code: "capacity";
      summary: string;
      manifest: ContextManifest;
    };

function messageTokens(message: ContextMessage): number {
  const calls = message.role === "assistant" && message.toolCalls ? JSON.stringify(message.toolCalls) : "";
  const text = message.role === "tool" ? `${message.toolName} ${message.content}` : `${message.content}${calls}`;
  return estimateTokens(text) + 4;
}

export function contextTokens(messages: readonly ContextMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}

function compactDiscoveryItem(item: unknown): Record<string, unknown> | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== "string") return null;

  const result: Record<string, unknown> = {
    id: row.id,
  };
  if (typeof row.kind === "string") result.kind = row.kind;
  if (typeof row.effect === "string") result.effect = row.effect;
  if (typeof row.syntax === "string") result.syntax = row.syntax;
  if (typeof row.approval === "string") result.approval = row.approval;
  if (Array.isArray(row.mutuallyExclusive)) result.mutuallyExclusive = row.mutuallyExclusive;
  if (typeof row.description === "string") {
    result.description = row.description.length > 200 ? `${row.description.slice(0, 197)}...` : row.description;
  }

  if (row.example && typeof row.example === "object") {
    const exampleStr = JSON.stringify(row.example);
    if (estimateTokens(exampleStr) <= 250) {
      result.example = row.example;
      if (row.suggestedInvocation && typeof row.suggestedInvocation === "object") {
        result.suggestedInvocation = row.suggestedInvocation;
      }
    } else {
      result.rediscoverable = true;
    }
  }

  return result;
}

function compactDiscoveryArray(items: unknown[], maxItems = 3): { items: Record<string, unknown>[]; omittedCount: number } {
  const kept: Record<string, unknown>[] = [];
  let omitted = 0;

  for (let i = 0; i < items.length; i++) {
    if (kept.length < maxItems) {
      const compacted = compactDiscoveryItem(items[i]);
      if (compacted) {
        kept.push(compacted);
      } else {
        omitted += 1;
      }
    } else {
      omitted += 1;
    }
  }

  return {
    items: kept,
    omittedCount: omitted,
  };
}

function compactResultData(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "results" && Array.isArray(value)) {
      kept.results = value.slice(0, 5).flatMap((item) => {
        if (!item || typeof item !== "object" || typeof item.url !== "string") return [];
        return [
          {
            url: item.url,
            ...(typeof item.title === "string" ? { title: item.title.slice(0, 200) } : {}),
            ...(typeof item.snippet === "string" ? { snippet: item.snippet.slice(0, 240) } : {}),
          },
        ];
      });
      if (value.length > 5) kept.resultsOmitted = value.length - 5;
      continue;
    }
    if (key === "items" && Array.isArray(value)) {
      kept.items = value.slice(0, 40).map((item) => {
        if (!item || typeof item !== "object") return item;
        const row = item as Record<string, unknown>;
        return {
          ...(typeof row.path === "string" ? { path: row.path } : {}),
          ...(typeof row.type === "string" ? { type: row.type } : {}),
        };
      });
      continue;
    }
    if (key === "matches" && Array.isArray(value)) {
      const compacted = compactDiscoveryArray(value, 3);
      kept.matches = compacted.items;
      if (compacted.omittedCount > 0) kept.matchesOmitted = compacted.omittedCount;
      continue;
    }
    if (key === "entries" && Array.isArray(value)) {
      const compacted = compactDiscoveryArray(value, 3);
      kept.entries = compacted.items;
      if (compacted.omittedCount > 0) kept.entriesOmitted = compacted.omittedCount;
      continue;
    }
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      kept[key] = value;
      continue;
    }
    if (key === "page" || key === "counts" || key === "scan") kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** Shorten a tool payload once the live turn no longer has room for every page. */
export function compactToolResult(content: string): string {
  try {
    const parsed = JSON.parse(content) as {
      action?: unknown;
      status?: unknown;
      summary?: unknown;
      code?: unknown;
      receiptId?: unknown;
      operationId?: unknown;
      data?: unknown;
      detail?: unknown;
      detailsAvailable?: unknown;
    };
    if (typeof parsed.summary !== "string") return content.length > 500 ? `${content.slice(0, 497)}...` : content;
    const data = compactResultData(parsed.data);
    let detail: string | undefined;
    if (typeof parsed.detail === "string") {
      try {
        const detailParsed = JSON.parse(parsed.detail);
        const compactedDetail = compactResultData(detailParsed);
        detail = compactedDetail ? JSON.stringify(compactedDetail) : parsed.detail.slice(0, 500);
      } catch {
        detail = parsed.detail.length > 500 ? `${parsed.detail.slice(0, 497)}...` : parsed.detail;
      }
    }
    return JSON.stringify({
      ...(typeof parsed.action === "string" ? { action: parsed.action } : {}),
      ...(typeof parsed.status === "string" ? { status: parsed.status } : {}),
      summary: parsed.summary.slice(0, 500),
      ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
      ...(typeof parsed.receiptId === "string" ? { receiptId: parsed.receiptId } : {}),
      ...(typeof parsed.operationId === "string" ? { operationId: parsed.operationId } : {}),
      ...(data ? { data } : {}),
      ...(detail ? { detail } : {}),
      ...(parsed.detailsAvailable === true ? { detailsAvailable: true } : {}),
    });
  } catch {
    return content.length > 500 ? `${content.slice(0, 497)}...` : content;
  }
}

export function fitToolMessages(messages: ContextMessage[], budget: number): ContextToolMessage[] {
  const compacted: ContextToolMessage[] = [];
  if (contextTokens(messages) <= budget) return compacted;
  const toolIndexes = messages.flatMap((message, index) => (message.role === "tool" ? [index] : []));
  for (const index of [...toolIndexes.slice(0, -1), ...toolIndexes.slice(-1)]) {
    const message = messages[index];
    if (!message || message.role !== "tool") continue;
    const compact = compactToolResult(message.content);
    if (compact.length < message.content.length) {
      message.content = compact;
      compacted.push(message);
    }
    if (contextTokens(messages) <= budget) return compacted;
  }
  return compacted;
}

function historyGroups(history: readonly ContextMessage[]): ContextMessage[][] {
  const groups: ContextMessage[][] = [];
  for (const message of history) {
    const current = groups.at(-1);
    if (message.role === "tool" && current) {
      current.push(message);
      continue;
    }
    groups.push([message]);
  }
  return groups;
}

export function buildTurnContext(input: TurnContextInput): TurnContext {
  if (input.renderUserText && input.includeUser !== false) {
    // Start with the smallest request (all redundant excerpts omitted), then
    // restore excerpts for trimmed messages and trim again until stable.
    let history = input.history;
    for (;;) {
      const built = buildTurnContext({
        ...input,
        history,
        userText: input.renderUserText(history),
        renderUserText: undefined,
      });
      if (!built.ok) return built;
      const kept = built.messages.slice(1, 1 + history.length - built.removedCount);
      if (built.removedCount === 0) {
        const removedCount = input.history.length - kept.length;
        return {
          ...built,
          removedCount,
          manifest: {
            ...built.manifest,
            historyIncludedCount: kept.length,
            historyOmittedCount: removedCount,
          },
        };
      }
      history = kept;
    }
  }
  const wireTokens = wireOverheadTokens({ tools: input.tools, format: input.format });
  const budget = Math.floor(input.numCtx * 0.75) - wireTokens;
  const core: ContextTextMessage = {
    role: "system",
    content: input.instructions ?? composeSystemPrompt(input.memory),
  };
  const latest: ContextTextMessage[] = input.includeUser === false ? [] : [{ role: "user", content: input.userText }];
  const mandatory = [core, ...latest, ...input.toolEvents];
  const mandatoryTokens = contextTokens(mandatory);
  const systemTokens = messageTokens(core);
  const userTokens = latest.reduce((sum, msg) => sum + messageTokens(msg), 0);
  const toolTokens = input.toolEvents.reduce((sum, msg) => sum + messageTokens(msg), 0);
  const buildManifest = (fits: boolean, keptHistory: readonly ContextMessage[]): ContextManifest => {
    const historyToks = contextTokens(keptHistory);
    const historyBytes = keptHistory.reduce((sum, msg) => sum + Buffer.byteLength(msg.content), 0);
    const omittedHistoryCount = Math.max(0, input.history.length - keptHistory.length);
    const sections: ContextSectionEstimate[] = [
      {
        id: "system",
        label: "System & role instructions",
        tokens: systemTokens,
        bytes: Buffer.byteLength(core.content),
      },
      ...(latest.length > 0
        ? [
            {
              id: "user",
              label: "User / task payload",
              tokens: userTokens,
              bytes: Buffer.byteLength(input.userText),
            },
          ]
        : []),
      ...(input.history.length > 0 || keptHistory.length > 0
        ? [
            {
              id: "history",
              label: "Conversation history",
              tokens: historyToks,
              bytes: historyBytes,
              includedCount: keptHistory.length,
              omittedCount: omittedHistoryCount,
            },
          ]
        : []),
      ...(input.toolEvents.length > 0
        ? [
            {
              id: "tools",
              label: "Tool results",
              tokens: toolTokens,
              bytes: input.toolEvents.reduce((sum, msg) => sum + Buffer.byteLength(msg.content), 0),
              includedCount: input.toolEvents.length,
            },
          ]
        : []),
      ...(wireTokens > 0
        ? [
            {
              id: "wire",
              label: "Wire schema & tool definitions",
              tokens: wireTokens,
              bytes:
                (input.tools ? Buffer.byteLength(JSON.stringify(PERMANENT_OLLAMA_TOOLS)) : 0) +
                (input.format ? Buffer.byteLength(JSON.stringify(input.format)) : 0),
            },
          ]
        : []),
    ];
    return {
      numCtx: input.numCtx,
      budgetTokens: budget + wireTokens,
      wireOverheadTokens: wireTokens,
      mandatoryTokens: mandatoryTokens + wireTokens,
      totalEstimatedTokens: mandatoryTokens + historyToks + wireTokens,
      compactedToolCount: 0,
      fits,
      historyIncludedCount: keptHistory.length,
      historyOmittedCount: omittedHistoryCount,
      toolEventsCount: input.toolEvents.length,
      sections,
    };
  };
  if (mandatoryTokens > budget) {
    return {
      ok: false,
      code: "capacity",
      summary: "The required instructions, user message, and tool results do not fit the context budget.",
      manifest: buildManifest(false, []),
    };
  }

  const kept: ContextMessage[] = [];
  let tokens = mandatoryTokens;
  const groups = historyGroups(input.history);
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (!group) continue;
    const cost = contextTokens(group);
    if (tokens + cost > budget) break;
    kept.unshift(...group);
    tokens += cost;
  }

  return {
    ok: true,
    messages: [core, ...kept, ...latest, ...input.toolEvents],
    removedCount: input.history.length - kept.length,
    manifest: buildManifest(true, kept),
  };
}

import type { ExecutionTrace, TraceNode } from "./execution-trace";
import { formatWorkDuration, liveWorkMs } from "./execution-trace";
import type {
  ContextManifest,
  ExchangeInspection,
  ExchangeTrace,
  ModelExchange,
  ModelGenerationSettings,
  ModelInvocationMetrics,
} from "./model-exchange";
import type { AgentId } from "./workflows";
import { redactDiagnostics } from "./diagnostic-redaction";

export type StoryStatusSymbol =
  "running" | "succeeded" | "warning" | "rejected" | "reused" | "timed_out" | "failed" | "stopped" | "skipped" | "waiting";

export const STORY_STATUS_GLYPH: Record<StoryStatusSymbol, string> = {
  running: "◌",
  succeeded: "✓",
  warning: "⚠",
  rejected: "⊘",
  reused: "↺",
  timed_out: "◷",
  failed: "✕",
  stopped: "■",
  skipped: "–",
  waiting: "?",
};

export type StoryActorKind = "agent" | "command" | "controller";

export type StoryActionIcon = "agent" | "controller" | "search" | "write" | "read" | "list" | "terminal" | "command";

export type StoryActor = {
  kind: StoryActorKind;
  role?: AgentId;
  colorRole: "decider" | "writer" | "commander" | "conversational" | "command" | "controller";
  icon: StoryActionIcon;
  name: string;
  tooltip: string;
};

export type StorySegment = { type: "text"; text: string } | { type: "pill"; text: string };

export type StageRailChip = {
  id: string;
  stageKey: string;
  label: string;
  status: StoryStatusSymbol;
  statusGlyph: string;
  durationMs?: number;
  durationText?: string;
  branchLabelBefore?: string;
  firstRowId?: string;
};

export type TaskVerdictKind = "Done" | "Answered" | "Incomplete" | "Failed" | "Stopped" | "Waiting" | "Running";

export type TaskVerdict = {
  verdict: TaskVerdictKind;
  reason?: string;
  activeDescription?: string;
  activeSegments?: StorySegment[];
  causalRowId?: string;
  overallDurationMs?: number;
  overallDurationText?: string;
};

export type StoryInspectorTab = "Overview" | "Request" | "Response" | "Context" | "Arguments" | "Result" | "Raw";

export type StoryInspectorModelView = {
  kind: "model";
  tabs: readonly ["Overview", "Request", "Response", "Context", "Raw"];
  agentRole: string;
  modelName: string;
  modelProfileId: string;
  configuredSettings?: ModelGenerationSettings;
  effectiveSettings?: ModelGenerationSettings;
  settingsSummary: string;
  metrics?: ModelInvocationMetrics;
  usageSummary: string;
  contextManifest?: ContextManifest;
  contextSummary: string;
  durationSummary: string;
  workflowSummary: string;
  requestedByRowId?: string;
  requestedByLabel?: string;
  consumedByRowId?: string;
  consumedByLabel?: string;
  requestMessages: Array<{ role: string; preview: string; full: string }>;
  offeredTools: string[];
  responseText: string;
  rawObject: unknown;
  detailsStatus: "available" | "expired" | "not_captured";
};

export type StoryInspectorCommandView = {
  kind: "command" | "controller";
  tabs: readonly ["Arguments", "Result", "Raw"];
  toolName: string;
  actionId?: string;
  submittedArgs: unknown;
  resolvedScope?: string;
  resolutionOrigin?: string;
  resolvedArgs?: unknown;
  argumentSource?: string;
  validationStatus: string;
  disposition: string;
  reasonCode?: string;
  summary: string;
  receiptId?: string;
  subjects: Array<{ path: string; role: string }>;
  priorAttemptRowId?: string;
  agentFeedback: string;
  workflowSummary: string;
  rawObject: unknown;
  detailsStatus: "available" | "expired" | "not_captured";
};

export type StoryRow = {
  id: string;
  nodeId: string;
  stageChipId?: string;
  actor: StoryActor;
  label: string;
  status: StoryStatusSymbol;
  statusGlyph: string;
  message: string;
  segments: StorySegment[];
  durationMs?: number;
  durationText?: string;
  phase?: "dispatch" | "return" | "paired";
  causalLinks: {
    requestedByRowId?: string;
    consumedByRowId?: string;
    priorAttemptRowId?: string;
    parentStageId?: string;
  };
  provenance: {
    executionId?: string;
    workflowId?: string;
    definitionVersion?: number;
    definitionHash?: string;
    stepId?: string;
    stepRunId?: string;
    invocationId?: string;
    toolCallId?: string;
    receiptId?: string;
    attemptId?: string;
  };
  inspector: StoryInspectorModelView | StoryInspectorCommandView;
};

export type ExecutionStoryProjection = {
  turnId: string;
  mode: "story" | "all-events";
  readiness: ExecutionTrace["readiness"];
  defaultExpanded: boolean;
  rail: StageRailChip[];
  verdict: TaskVerdict;
  rows: StoryRow[];
};

const WORKFLOW_DISPLAY_NAMES: Record<string, string> = {
  commander: "Commands",
  conversational: "Conversation",
  obsidian: "Obsidian",
};

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  decision: "Decider",
  decider: "Decider",
  writer: "Writer",
  commander: "Commander",
  conversational: "Conversational",
};

/** Parse `[pill]` segments from a story message while stripping brackets for plain text. */
export function parseStorySegments(template: string): {
  message: string;
  segments: StorySegment[];
} {
  const segments: StorySegment[] = [];
  let plain = "";
  const pattern = /\[([^\]]+)\]/g;
  let lastIndex = 0;
  let match = pattern.exec(template);
  while (match !== null) {
    if (match.index > lastIndex) {
      const chunk = template.slice(lastIndex, match.index);
      segments.push({ type: "text", text: chunk });
      plain += chunk;
    }
    const pill = match[1] ?? "";
    segments.push({ type: "pill", text: pill });
    plain += pill;
    lastIndex = match.index + match[0].length;
    match = pattern.exec(template);
  }
  if (lastIndex < template.length) {
    const rest = template.slice(lastIndex);
    segments.push({ type: "text", text: rest });
    plain += rest;
  }
  return { message: plain, segments };
}

/** Format collection previews as `Found [example] and N more` per UX spec §4. */
export function formatCollectionPreview(
  verb: string,
  items: readonly string[],
  options?: { totalKnown?: number; hasMore?: boolean; suffix?: string },
): string {
  if (items.length === 0) return `${verb} 0 items`;
  const first = items[0] ?? "item";
  const total = options?.totalKnown ?? items.length;
  const remaining = Math.max(0, total - 1);
  const tail = options?.suffix ? `; ${options.suffix}` : "";
  if (remaining === 0 && !options?.hasMore) {
    return `${verb} [${first}]${tail}`;
  }
  if (options?.hasMore && options.totalKnown === undefined) {
    return `${verb} [${first}] and more available${tail}`;
  }
  return `${verb} [${first}] and ${remaining} more${tail}`;
}

export function formatEventDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 10_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const colonIdx = cleaned.indexOf(":/");
  const withoutScheme = colonIdx >= 0 ? cleaned.slice(colonIdx + 2) : cleaned;
  const parts = withoutScheme.split("/").filter(Boolean);
  return parts.at(-1) ?? rawPath;
}

function scopeFromSubjectPath(rawPath: string): string | undefined {
  const match = /^([a-z0-9_-]+):\//i.exec(rawPath.trim());
  if (!match?.[1]) return undefined;
  const raw = match[1];
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function parseJsonSafe(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function inferAgentRole(node: TraceNode): AgentId {
  const explicit = node.correlation?.agentId;
  if (explicit === "decision" || explicit === "writer" || explicit === "commander" || explicit === "conversational") {
    return explicit;
  }
  if (explicit === "decider") {
    return "decision";
  }
  const profile = node.correlation?.modelProfileId ?? "";
  if (node.kind === "routing" || profile === "decision" || profile === "routing") {
    return "decision";
  }
  const stepId = (node.correlation?.stepId ?? node.label).toLowerCase();
  if (stepId === "assess" || stepId === "assessment" || stepId === "operation" || stepId === "route") {
    return "decision";
  }
  if (
    stepId.includes("write") ||
    stepId.includes("synthesize") ||
    stepId === "select-note" ||
    profile === "writer" ||
    profile === "responder"
  ) {
    return "writer";
  }
  if (stepId.includes("direct") || stepId.includes("clarify") || profile === "conversational") {
    return "conversational";
  }
  return "commander";
}

function makeAgentActor(role: AgentId, activityPurpose: string): StoryActor {
  const name = AGENT_DISPLAY_NAMES[role] ?? "Agent";
  return {
    kind: "agent",
    role,
    colorRole: role === "decision" ? "decider" : role,
    icon: "agent",
    name,
    tooltip: `${name} · AI agent — ${activityPurpose}`,
  };
}

function makeControllerActor(name: string, purpose: string): StoryActor {
  return {
    kind: "controller",
    colorRole: "controller",
    icon: "controller",
    name,
    tooltip: `${name} · workflow controller — ${purpose}`,
  };
}

function makeCommandActor(node: TraceNode): StoryActor {
  const tool = node.toolName ?? "";
  const args = parseJsonSafe(node.argsJson);
  const argAction = tool === "actions.invoke" && typeof args?.id === "string" ? args.id : undefined;
  const action = node.actionId ?? argAction ?? tool;
  if (
    (tool === "capabilities.search" && !["files.search", "files.next", "web.search", "web.next"].includes(action)) ||
    action === "capabilities.search"
  ) {
    return {
      kind: "command",
      colorRole: "command",
      icon: "search",
      name: "Catalog search",
      tooltip: "Catalog search · deterministic command — searches available commands by keyword",
    };
  }
  if (tool === "capabilities.list" || action === "capabilities.list") {
    return {
      kind: "command",
      colorRole: "command",
      icon: "list",
      name: "Catalog list",
      tooltip: "Catalog list · deterministic command — lists commands in a category",
    };
  }
  if (tool === "capabilities.describe" || action === "capabilities.describe") {
    return {
      kind: "command",
      colorRole: "command",
      icon: "read",
      name: "Command schema",
      tooltip: "Command schema · deterministic command — reads parameters and constraints for a command",
    };
  }
  if (action === "files.scopes" || tool === "files.scopes") {
    return {
      kind: "command",
      colorRole: "command",
      icon: "list",
      name: "Folder scopes",
      tooltip: "Folder scopes · deterministic command — lists authorized local folder scopes",
    };
  }
  if (action.startsWith("files.search")) {
    return {
      kind: "command",
      colorRole: "command",
      icon: "search",
      name: "File search",
      tooltip: "File search · deterministic command — searches local files within an authorized scope",
    };
  }
  if (action.startsWith("files.read")) {
    return {
      kind: "command",
      colorRole: "command",
      icon: "read",
      name: "Read file",
      tooltip: "Read file · deterministic command — reads content from a local file",
    };
  }
  if (action.startsWith("web.search")) {
    return {
      kind: "command",
      colorRole: "command",
      icon: "search",
      name: "Web search",
      tooltip: "Web search · deterministic command — queries configured web search providers",
    };
  }
  if (action === "obsidian.create") {
    return {
      kind: "command",
      colorRole: "command",
      icon: "write",
      name: "Obsidian create",
      tooltip: "Obsidian create · deterministic command — creates a note without overwriting existing notes",
    };
  }
  if (action.startsWith("obsidian.")) {
    const verb = action.split(".")[1] ?? "action";
    return {
      kind: "command",
      colorRole: "command",
      icon: verb === "read" || verb === "search" ? verb : "write",
      name: `Obsidian ${verb}`,
      tooltip: `Obsidian ${verb} · deterministic command — performs a deterministic Obsidian vault operation`,
    };
  }
  return {
    kind: "command",
    colorRole: "command",
    icon: node.activity === "search" ? "search" : node.activity === "read" ? "read" : node.activity === "change" ? "write" : "command",
    name: action || "Command",
    tooltip: `${action || "Command"} · deterministic command — executes a validated host command`,
  };
}

function statusSymbolForCall(node: TraceNode): StoryStatusSymbol {
  if (node.lifecycle === "running") return "running";
  if (node.lifecycle === "waiting") return "waiting";
  if (node.disposition === "reused") return "reused";
  if (node.disposition === "unattempted" || node.outcome === "skipped") return "skipped";
  if (
    node.disposition === "rejected" ||
    node.disposition === "blocked" ||
    node.outcome === "blocked" ||
    node.reasonCategory === "invalid" ||
    node.reasonCategory === "unsupported" ||
    node.reasonCategory === "forbidden"
  ) {
    return "rejected";
  }
  if (node.outcome === "cancelled") return "stopped";
  if (node.outcome === "partial" || node.outcome === "uncertain") return "warning";
  if (node.outcome === "failed") return "failed";
  if ((node.providerIssues?.length ?? 0) > 0) return "warning";
  return "succeeded";
}

function statusSymbolForStage(step: TraceNode, childCalls: readonly TraceNode[]): StoryStatusSymbol {
  if (step.lifecycle === "running") return "running";
  if (step.lifecycle === "waiting") return "waiting";
  if (step.reasonCode === "model_timeout" || (step.summary !== undefined && /reached its time limit/i.test(step.summary))) {
    return "timed_out";
  }
  if (step.reasonCode === "citation_check_rejected" || step.outcome === "partial") {
    const nonDiscovery = childCalls.filter((c) => c.support !== "discovery");
    const allWebSearches =
      nonDiscovery.length > 0 &&
      nonDiscovery.every((c) => (c.actionId ?? c.toolName) === "web.search") &&
      nonDiscovery.some((c) => c.outcome === "succeeded" || c.outcome === "partial");
    if (allWebSearches && step.reasonCode !== "citation_check_rejected") {
      return "succeeded";
    }
    const lastExecuted = nonDiscovery.filter((c) => c.disposition === "executed" && !c.superseded).at(-1);
    if (lastExecuted?.outcome === "succeeded" && step.reasonCode !== "citation_check_rejected" && step.summary === undefined) {
      return "succeeded";
    }
    return "warning";
  }
  if (step.outcome === "cancelled") return "stopped";
  if (
    step.outcome === "failed" ||
    step.outcome === "blocked" ||
    (step.summary !== undefined &&
      /stopped before its hard limit|could not decode|no progress|do not fit the context budget/i.test(step.summary))
  ) {
    return "failed";
  }
  return "succeeded";
}

function displayEngineName(engine: string): string {
  const known: Record<string, string> = { duckduckgo: "DuckDuckGo", brave: "Brave", bing: "Bing", google: "Google" };
  return known[engine.toLowerCase()] ?? engine;
}

function describeCallRow(node: TraceNode, priorCalls: readonly TraceNode[]): { label: string; template: string } {
  const tool = node.toolName ?? "";
  const args = parseJsonSafe(node.argsJson);
  const argAction = tool === "actions.invoke" && typeof args?.id === "string" ? args.id : undefined;
  const action = node.actionId ?? argAction ?? tool;
  const invokeArgs =
    args && typeof args.args === "object" && args.args !== null && !Array.isArray(args.args)
      ? (args.args as Record<string, unknown>)
      : args;
  const detail = parseJsonSafe(node.detailJson);
  const summary = node.summary ?? "";

  if (
    (tool === "capabilities.search" && !["files.search", "files.next", "web.search", "web.next"].includes(action)) ||
    action === "capabilities.search"
  ) {
    const query = typeof args?.query === "string" ? args.query : undefined;
    if (node.lifecycle === "running") {
      return {
        label: "Catalog search",
        template: query ? `Searching commands for [${query}]…` : "Searching commands…",
      };
    }
    if (node.disposition === "reused") {
      return {
        label: "Catalog search",
        template: "Reused previous result; search did not run again",
      };
    }
    if (node.disposition === "blocked" || node.reasonCode === "guard_blocked") {
      return {
        label: "Catalog search",
        template: "Blocked: same request repeated without new work",
      };
    }
    if (node.disposition === "unattempted") {
      return {
        label: "Catalog search",
        template: "Not attempted after earlier stop",
      };
    }
    const matches = Array.isArray(detail?.matches)
      ? detail.matches
          .map((item) =>
            typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string"
              ? (item as { id: string }).id
              : undefined,
          )
          .filter((id): id is string => Boolean(id))
      : [];
    if (matches.length > 0) {
      return {
        label: "Catalog search",
        template: formatCollectionPreview("Found", matches),
      };
    }
    const countMatch = /^(\d+)\s+command\s+match/i.exec(summary);
    const count = countMatch ? Number(countMatch[1]) : undefined;
    if (count === 0) {
      return {
        label: "Catalog search",
        template: query ? `No command matched [${query}]` : "No matching command found",
      };
    }
    if (count !== undefined && count > 0) {
      return {
        label: "Catalog search",
        template: query ? `Found ${count} commands matching [${query}]` : `Found ${count} matching commands`,
      };
    }
    return {
      label: "Catalog search",
      template: summary || "Catalog search completed",
    };
  }

  if (tool === "capabilities.list" || action === "capabilities.list") {
    const category = typeof args?.category === "string" ? args.category : undefined;
    if (node.disposition === "reused") {
      return {
        label: "Catalog list",
        template: "Reused previous command list; did not run again",
      };
    }
    if (node.disposition === "blocked" || node.reasonCode === "guard_blocked") {
      return {
        label: "Catalog list",
        template: "Blocked: same request repeated without new work",
      };
    }
    if (category) {
      return {
        label: "Catalog list",
        template: `[${category}] commands listed`,
      };
    }
    return {
      label: "Catalog list",
      template: summary || "Available command categories listed",
    };
  }

  if (tool === "capabilities.describe" || action === "capabilities.describe") {
    const id = typeof args?.id === "string" ? args.id : undefined;
    if (node.disposition === "reused") {
      return {
        label: "Command schema",
        template: id ? `Reused schema for [${id}]; did not read again` : "Reused command schema",
      };
    }
    if (id) {
      return {
        label: "Command schema",
        template: `Described [${id}] parameters`,
      };
    }
    return {
      label: "Command schema",
      template: summary || "Command schema inspected",
    };
  }

  if (node.reasonCode === "unknown_tool") {
    return {
      label: tool || "Unknown tool",
      template: `Rejected: [${tool || "tool"}] is not a direct tool; use [actions.invoke]`,
    };
  }

  if (action === "files.scopes") {
    const scopes = Array.isArray(detail?.scopes)
      ? detail.scopes
          .map((s) =>
            typeof s === "object" && s !== null && typeof (s as { name?: unknown; id?: unknown }).name === "string"
              ? (s as { name: string }).name
              : typeof s === "object" && s !== null && typeof (s as { id?: unknown }).id === "string"
                ? (s as { id: string }).id
                : undefined,
          )
          .filter((s): s is string => Boolean(s))
      : [];
    if (scopes.length > 0) {
      return {
        label: "Folder scopes",
        template: formatCollectionPreview("Listed", scopes),
      };
    }
    const firstScope = node.subjects?.[0]?.path ? scopeFromSubjectPath(node.subjects[0].path) : undefined;
    if (firstScope) {
      return {
        label: "Folder scopes",
        template: `Listed [${firstScope}] scope`,
      };
    }
    return {
      label: "Folder scopes",
      template: summary || "Authorized folder scopes listed",
    };
  }

  if (action.startsWith("files.search")) {
    const query =
      typeof invokeArgs?.query === "string" ? invokeArgs.query : typeof invokeArgs?.pattern === "string" ? invokeArgs.pattern : undefined;
    const scope =
      typeof invokeArgs?.scope === "string"
        ? invokeArgs.scope
        : node.subjects?.[0]?.path
          ? scopeFromSubjectPath(node.subjects[0].path)
          : undefined;
    if (node.lifecycle === "running") {
      return {
        label: "File search",
        template:
          scope && query ? `Searching [${scope}] for “${query}”…` : query ? `Searching files for “${query}”…` : "Searching local files…",
      };
    }
    if (node.disposition === "reused") {
      return {
        label: "File search",
        template: "Reused previous search result; did not run again",
      };
    }
    const subjectFiles = (node.subjects ?? []).map((s) => basenameOf(s.path));
    if (subjectFiles.length > 0) {
      // Subjects are capped; only a recorded total is a total. A page with more remaining says so.
      const paging = node.collection;
      const total = paging?.total ?? (paging && !paging.hasMore ? (paging.returned ?? subjectFiles.length) : undefined);
      return {
        label: "File search",
        template: formatCollectionPreview("Found", subjectFiles, {
          ...(total !== undefined ? { totalKnown: total } : {}),
          hasMore: paging ? paging.hasMore || total === undefined : subjectFiles.length >= 40,
          ...(total === undefined && paging?.returned !== undefined ? { suffix: `${paging.returned} on this page` } : {}),
        }),
      };
    }
    return {
      label: "File search",
      template: summary || "Local file search completed",
    };
  }

  if (action.startsWith("files.read")) {
    const file = node.subjects?.[0]?.path
      ? basenameOf(node.subjects[0].path)
      : typeof invokeArgs?.path === "string"
        ? basenameOf(invokeArgs.path)
        : undefined;
    if (node.lifecycle === "running") {
      return {
        label: "Read file",
        template: file ? `Reading [${file}]…` : "Reading file…",
      };
    }
    if (file) {
      return {
        label: "Read file",
        template: `Read [${file}]`,
      };
    }
    return {
      label: "Read file",
      template: summary || "Read file",
    };
  }

  if (action === "obsidian.create") {
    const file = node.subjects?.[0]?.path
      ? basenameOf(node.subjects[0].path)
      : typeof invokeArgs?.path === "string"
        ? basenameOf(invokeArgs.path)
        : undefined;
    const scope = node.subjects?.[0]?.path ? scopeFromSubjectPath(node.subjects[0].path) : undefined;
    if (node.disposition === "reused") {
      const priorRejected = priorCalls.some(
        (c) => (c.actionId ?? c.toolName) === "obsidian.create" && (c.disposition === "rejected" || c.outcome === "failed"),
      );
      return {
        label: "Create note",
        template: priorRejected ? "Same rejected attempt repeated; nothing executed" : "Reused previous result; note was not created again",
      };
    }
    if (node.disposition === "rejected" || node.outcome === "failed") {
      if (/content\s+or\s+contentRef/i.test(summary)) {
        return {
          label: "Create note",
          template:
            invokeArgs?.content !== undefined && invokeArgs?.contentRef !== undefined
              ? "Rejected: [content] and [contentRef] both supplied"
              : "Rejected: supply [content] or [contentRef]",
        };
      }
      return {
        label: "Create note",
        template: `Rejected: ${summary || node.reasonCode || "invalid arguments"}`,
      };
    }
    if (file && scope) {
      return {
        label: "Create note",
        template: `Created [${file}] in [${scope}]`,
      };
    }
    if (file) {
      return {
        label: "Create note",
        template: `Created [${file}]`,
      };
    }
    return {
      label: "Create note",
      template: summary || "Created note",
    };
  }

  if (action.startsWith("web.search")) {
    const results = Array.isArray(detail?.results) ? (detail.results as Array<{ title?: unknown; url?: unknown }>) : [];
    const titles = results
      .map((r) => (typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined))
      .filter((t): t is string => Boolean(t));
    const urls = results.map((r) => (typeof r.url === "string" ? r.url : undefined)).filter((u): u is string => Boolean(u));
    const priorUrls = new Set<string>();
    for (const prior of priorCalls) {
      if ((prior.actionId ?? prior.toolName) !== "web.search") continue;
      const priorDetail = parseJsonSafe(prior.detailJson);
      const priorResults = Array.isArray(priorDetail?.results) ? (priorDetail.results as Array<{ url?: unknown }>) : [];
      for (const item of priorResults) {
        if (typeof item.url === "string") priorUrls.add(item.url);
      }
    }
    const seenCount = urls.filter((u) => priorUrls.has(u)).length;
    const providerFailures = Array.isArray(detail?.failures)
      ? (detail.failures as Array<{ engine?: unknown; provider?: unknown; error?: unknown }>)
      : [];
    const issue =
      node.providerIssues?.[0] ??
      (providerFailures[0]
        ? {
            engine: String(providerFailures[0].engine ?? providerFailures[0].provider ?? "provider"),
            outcome: typeof providerFailures[0].error === "string" ? providerFailures[0].error : "error",
          }
        : undefined);
    let warningSuffix: string | undefined;
    if (issue) {
      const providerName = displayEngineName(issue.engine);
      const reason = /captcha|block/i.test(issue.outcome)
        ? "CAPTCHA"
        : /timeout/i.test(issue.outcome)
          ? "timed out"
          : issue.outcome.replace(/_/gu, " ");
      const extra = (node.providerIssues?.length ?? 0) > 1 ? ` and ${(node.providerIssues?.length ?? 1) - 1} more provider` : "";
      warningSuffix = `[${providerName}] unavailable (${reason})${extra}`;
    }
    if (titles.length > 0) {
      const firstTitle = titles[0] ?? "result";
      const rest = Math.max(0, titles.length - 1);
      const seenClause = seenCount > 0 ? `, ${seenCount} seen earlier` : "";
      const moreClause = node.collection?.hasMore ? ", more available" : "";
      const tail = warningSuffix ? `; ${warningSuffix}` : "";
      return {
        label: "Web search",
        template:
          rest > 0
            ? `Found [${firstTitle}] and ${rest} more${moreClause}${seenClause}${tail}`
            : `Found [${firstTitle}]${moreClause}${seenClause}${tail}`,
      };
    }
    return {
      label: "Web search",
      template: warningSuffix ? `${summary || "Web search completed"}; ${warningSuffix}` : summary || "Web search completed",
    };
  }

  return {
    label: node.label || action || "Command",
    template: summary || `${action || "Command"} ${node.outcome}`,
  };
}

function buildModelInspector(
  node: TraceNode,
  actor: StoryActor,
  exchange: ModelExchange | undefined,
  detailsStatus: "available" | "expired" | "not_captured",
  links: {
    requestedByRowId?: string;
    requestedByLabel?: string;
    consumedByRowId?: string;
    consumedByLabel?: string;
  },
): StoryInspectorModelView {
  const effective = exchange?.effectiveSettings;
  const configured = exchange?.configuredSettings;
  const metrics = exchange?.metrics;
  const manifest = exchange?.contextManifest;
  const requestModel =
    exchange?.request && typeof exchange.request === "object" && typeof (exchange.request as { model?: unknown }).model === "string"
      ? (exchange.request as { model: string }).model
      : undefined;
  const modelName = effective?.model ?? requestModel ?? (configured?.model ? `${configured.model} (configured)` : "Not captured");
  const profileId =
    effective?.profileId ?? configured?.profileId ?? exchange?.agent?.modelProfileId ?? node.correlation?.modelProfileId ?? "Not captured";

  // Effective values come from the exact request; "not sent" means the provider default applied.
  const setting = (name: string, sent: string | undefined, configuredValue: string | undefined): string => {
    const value = !effective ? "Not captured" : (sent ?? "not sent (provider default)");
    return configuredValue !== undefined && configuredValue !== sent && effective
      ? `${name} ${value} (configured ${configuredValue})`
      : `${name} ${value}`;
  };
  const onOff = (value: boolean | undefined): string | undefined => (value === undefined ? undefined : value ? "on" : "off");
  const settingsSummary = [
    setting("temperature", effective?.temperature?.toString(), configured?.temperature?.toString()),
    setting("thinking", onOff(effective?.think), onOff(configured?.think)),
    setting("assigned window", effective?.numCtx?.toLocaleString("en-US"), configured?.numCtx?.toLocaleString("en-US")),
  ].join(" · ");

  let usageSummary = "Not captured";
  if (metrics) {
    const windowLimit = metrics.assignedContextWindow ?? effective?.numCtx ?? undefined;
    const inputPart =
      metrics.promptTokens !== undefined && metrics.promptTokens !== null
        ? windowLimit !== undefined
          ? `input ${metrics.promptTokens.toLocaleString("en-US")} tokens of ${windowLimit.toLocaleString("en-US")}`
          : `input ${metrics.promptTokens.toLocaleString("en-US")} tokens`
        : metrics.estimatedPromptTokens !== undefined
          ? windowLimit !== undefined
            ? `input ~${metrics.estimatedPromptTokens.toLocaleString("en-US")} tokens (estimated) of ${windowLimit.toLocaleString("en-US")}`
            : `input ~${metrics.estimatedPromptTokens.toLocaleString("en-US")} tokens (estimated)`
          : "input Not captured";
    const outputPart =
      metrics.generatedTokens !== undefined && metrics.generatedTokens !== null
        ? `output ${metrics.generatedTokens.toLocaleString("en-US")} tokens`
        : "output Not captured";
    usageSummary = `${inputPart} · ${outputPart}`;
  } else if (detailsStatus === "expired") {
    usageSummary = "Expired (retention window elapsed)";
  }

  let contextSummary = "Not captured";
  if (manifest) {
    const sectionText = manifest.sections.map((s) => `${s.id}: ~${s.tokens} tok`).join(", ");
    contextSummary = `Total ~${manifest.totalEstimatedTokens} of ${manifest.budgetTokens} budget tokens (${manifest.fits ? "fits" : "exceeded"})${sectionText ? ` · ${sectionText}` : ""}`;
  } else if (detailsStatus === "expired") {
    contextSummary = "Expired (retention window elapsed)";
  }

  const durationMs = metrics?.wallTimeMs ?? node.durationMs ?? undefined;
  const durationSummary =
    durationMs !== undefined
      ? `${formatEventDuration(durationMs) ?? `${durationMs}ms`}${
          node.startedAt !== undefined && node.finishedAt !== undefined
            ? `${metrics?.wallTimeMs !== undefined && metrics.wallTimeMs !== null ? " provider time" : " stage time"} · stage ${formatEventDuration(Math.max(0, node.finishedAt - node.startedAt))} · started ${new Date(node.startedAt).toISOString()} / ended ${new Date(node.finishedAt).toISOString()}`
            : ""
        }`
      : "Not captured";

  const wfId = node.correlation?.workflowId;
  const wfVersion = node.correlation?.definitionVersion;
  const wfHash = node.correlation?.definitionHash;
  const stepId = node.correlation?.stepId;
  const workflowSummary = wfId
    ? `${wfId}${wfVersion !== undefined ? ` v${wfVersion}` : ""}${wfHash ? ` (${wfHash.slice(0, 8)})` : ""}${stepId ? ` · step ${stepId}` : ""}`
    : "Routing / pre-workflow";

  const requestMessages: Array<{ role: string; preview: string; full: string }> = [];
  const offeredTools: string[] = [];
  if (exchange?.request && typeof exchange.request === "object" && exchange.request !== null) {
    const req = exchange.request as Record<string, unknown>;
    if (Array.isArray(req.messages)) {
      for (const msg of req.messages) {
        if (typeof msg === "object" && msg !== null) {
          const m = msg as Record<string, unknown>;
          const role = typeof m.role === "string" ? m.role : "message";
          const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
          requestMessages.push({
            role,
            preview: content.length > 140 ? `${content.slice(0, 140)}…` : content,
            full: content,
          });
        }
      }
    }
    if (Array.isArray(req.tools)) {
      for (const tool of req.tools) {
        if (typeof tool === "object" && tool !== null) {
          const fn = (tool as { function?: { name?: unknown } }).function;
          if (typeof fn?.name === "string") offeredTools.push(fn.name);
        }
      }
    }
  }

  let responseFromChunks = "";
  if (Array.isArray(exchange?.response)) {
    for (const chunk of exchange.response) {
      if (typeof chunk === "object" && chunk !== null) {
        const msg = (chunk as { message?: { content?: unknown } }).message;
        if (typeof msg?.content === "string") {
          responseFromChunks += msg.content;
        }
      }
    }
  }
  const responseText =
    responseFromChunks.length > 0
      ? responseFromChunks
      : exchange?.error
        ? `Error: ${exchange.error}`
        : detailsStatus === "expired"
          ? "Expired (retention window elapsed)"
          : "Not captured";

  return {
    kind: "model",
    tabs: ["Overview", "Request", "Response", "Context", "Raw"],
    agentRole: actor.name,
    modelName,
    modelProfileId: profileId,
    ...(configured ? { configuredSettings: configured } : {}),
    ...(effective ? { effectiveSettings: effective } : {}),
    settingsSummary,
    ...(metrics ? { metrics } : {}),
    usageSummary,
    ...(manifest ? { contextManifest: manifest } : {}),
    contextSummary,
    durationSummary,
    workflowSummary,
    ...(links.requestedByRowId ? { requestedByRowId: links.requestedByRowId } : {}),
    ...(links.requestedByLabel ? { requestedByLabel: links.requestedByLabel } : {}),
    ...(links.consumedByRowId ? { consumedByRowId: links.consumedByRowId } : {}),
    ...(links.consumedByLabel ? { consumedByLabel: links.consumedByLabel } : {}),
    requestMessages,
    offeredTools,
    responseText,
    rawObject: exchange ?? node,
    detailsStatus,
  };
}

function buildCommandInspector(
  node: TraceNode,
  kind: "command" | "controller",
  priorAttemptRowId: string | undefined,
  rawOverride?: unknown,
): StoryInspectorCommandView {
  const args = parseJsonSafe(node.argsJson);
  const detail = parseJsonSafe(node.detailJson);
  const scope = node.subjects?.[0]?.path !== undefined ? scopeFromSubjectPath(node.subjects[0].path) : undefined;
  const wfId = node.correlation?.workflowId;
  const wfVersion = node.correlation?.definitionVersion;
  const wfHash = node.correlation?.definitionHash;
  const stepId = node.correlation?.stepId;
  const workflowSummary = wfId
    ? `${wfId}${wfVersion !== undefined ? ` v${wfVersion}` : ""}${wfHash ? ` (${wfHash.slice(0, 8)})` : ""}${stepId ? ` · step ${stepId}` : ""}`
    : "Not captured";

  const hasCapturedArgs = node.argsJson !== undefined || kind === "controller";
  return {
    kind,
    tabs: ["Arguments", "Result", "Raw"],
    toolName: node.toolName ?? node.label,
    ...(node.actionId ? { actionId: node.actionId } : {}),
    submittedArgs: args ?? (kind === "controller" ? (detail ?? "Controller transition") : "Not captured"),
    ...(node.resolution?.scope || scope ? { resolvedScope: node.resolution?.scope ?? scope } : {}),
    ...(node.resolution?.origin ? { resolutionOrigin: node.resolution.origin } : {}),
    ...(node.resolution?.argsJson ? { resolvedArgs: parseJsonSafe(node.resolution.argsJson) } : {}),
    ...(node.resolution?.argumentSource ? { argumentSource: node.resolution.argumentSource } : {}),
    validationStatus:
      node.disposition === "rejected" || node.disposition === "blocked"
        ? `Blocked (${node.reasonCode ?? node.reasonCategory ?? "policy"})`
        : node.disposition === "reused"
          ? `Reused (${node.reasonCode ?? "duplicate_feedback"})`
          : node.outcome,
    disposition: node.disposition,
    ...(node.reasonCode ? { reasonCode: node.reasonCode } : {}),
    summary: node.summary ?? node.label,
    ...(node.correlation?.receiptId ? { receiptId: node.correlation.receiptId } : {}),
    subjects: (node.subjects ?? []).map((s) => ({
      path: s.path,
      role: s.role,
    })),
    ...(priorAttemptRowId ? { priorAttemptRowId } : {}),
    agentFeedback: node.summary ?? "Not captured",
    workflowSummary,
    rawObject: rawOverride ?? {
      node,
      ...(args ? { args } : {}),
      ...(detail ? { detail } : {}),
    },
    detailsStatus: hasCapturedArgs || node.summary ? "available" : "not_captured",
  };
}

export function projectExecutionStory(
  trace: ExecutionTrace,
  options?: {
    mode?: "story" | "all-events";
    inspection?: ExchangeInspection;
    now?: number;
  },
): ExecutionStoryProjection {
  trace = redactDiagnostics(trace);
  const mode = options?.mode ?? "story";
  const inspection = options?.inspection;
  const detailsStatus = inspection?.detailsStatus ?? "not_captured";
  const exchangesByInvocation = new Map<string, ModelExchange[]>();
  if (inspection?.requests) {
    for (const ex of inspection.requests) {
      const invId = ex.invocation?.id;
      if (!invId) continue;
      const rounds = exchangesByInvocation.get(invId) ?? [];
      rounds.push(ex);
      exchangesByInvocation.set(invId, rounds);
    }
  }
  const latestExchange = (invocationId: string | undefined): ModelExchange | undefined =>
    invocationId ? exchangesByInvocation.get(invocationId)?.at(-1) : undefined;
  const firstExchange = (invocationId: string | undefined): ModelExchange | undefined =>
    invocationId ? exchangesByInvocation.get(invocationId)?.[0] : undefined;
  const traceEvents: readonly ExchangeTrace[] = inspection?.trace ?? [];

  const workflowNode = trace.nodes.find((n) => n.kind === "workflow");
  const workflowId = workflowNode?.correlation?.workflowId ?? trace.nodes.find((n) => n.correlation?.workflowId)?.correlation?.workflowId;
  const workflowDisplay = workflowId ? (WORKFLOW_DISPLAY_NAMES[workflowId.toLowerCase()] ?? workflowId) : undefined;

  const sortedNodes = [...trace.nodes].sort((a, b) => a.order - b.order);
  for (const event of traceEvents) {
    if (event.kind !== "command_resolution" || !isRecordData(event.payload) || typeof event.payload.toolCallId !== "string") continue;
    const resolved = event.payload.resolved;
    const toolCallId = event.payload.toolCallId;
    if (!isRecordData(resolved) || !isRecordData(resolved.args)) continue;
    const node = sortedNodes.find((candidate) => candidate.kind === "call" && candidate.correlation?.toolCallId === toolCallId);
    if (!node) continue;
    const args = JSON.stringify(redactDiagnostics(resolved.args));
    node.resolution = { ...node.resolution, argumentSource: "owner-admission", ...(args.length <= 4000 ? { argsJson: args } : {}) };
  }
  const rail: StageRailChip[] = [];
  const rows: StoryRow[] = [];

  let pendingBranchLabel: string | undefined;

  const pushRow = (row: StoryRow): void => {
    rows.push(row);
  };
  const shownBoundaryEvents = new Set<string>();
  const pushAgentBoundary = (
    kind: "agent_dispatch" | "agent_return",
    input: { node: TraceNode; chipId: string; rowId: string; status: StoryStatusSymbol },
  ): void => {
    const { node, chipId, rowId } = input;
    if (mode !== "all-events" || !node.correlation?.invocationId) return;
    const event = traceEvents.find((entry) => entry.kind === kind && entry.agent?.invocationId === node.correlation?.invocationId);
    if (!event || shownBoundaryEvents.has(event.id)) return;
    shownBoundaryEvents.add(event.id);
    const dispatch = kind === "agent_dispatch";
    const stop = isRecordData(event.payload) ? event.payload.stop : undefined;
    const status: StoryStatusSymbol = dispatch
      ? "succeeded"
      : stop === "failed"
        ? "failed"
        : stop === "cancelled"
          ? "stopped"
          : input.status;
    const role = event.agent?.modelProfileId ?? event.agent?.agentId ?? inferAgentRole(node);
    const parsed = parseStorySegments(dispatch ? `Dispatched [${role}]` : `Received model-loop output from [${role}]`);
    pushRow({
      id: `${rowId}:${dispatch ? "dispatch" : "return"}`,
      nodeId: node.id,
      stageChipId: chipId,
      actor: makeControllerActor("Controller", "dispatches agent work and receives its model-loop result"),
      label: dispatch ? "Agent dispatch" : "Agent return",
      status,
      statusGlyph: STORY_STATUS_GLYPH[status],
      message: parsed.message,
      segments: parsed.segments,
      phase: dispatch ? "dispatch" : "return",
      causalLinks: { parentStageId: chipId, ...(dispatch ? { consumedByRowId: rowId } : { requestedByRowId: rowId }) },
      provenance: {
        invocationId: node.correlation.invocationId,
        ...(node.kind === "step" ? { stepRunId: node.id } : {}),
        ...(event.agent?.modelProfileId ? { modelProfileId: event.agent.modelProfileId } : {}),
      },
      inspector: buildCommandInspector(node, "controller", undefined, event),
    });
  };

  for (const node of sortedNodes) {
    if (node.kind === "workflow") {
      continue;
    }
    if (node.id.endsWith(":handoff")) {
      continue;
    }

    if (node.kind === "routing") {
      const status: StoryStatusSymbol =
        node.lifecycle === "running"
          ? "running"
          : node.outcome === "cancelled"
            ? "stopped"
            : node.reasonCode === "model_timeout"
              ? "timed_out"
              : node.outcome === "failed" || node.outcome === "blocked"
                ? "failed"
                : "succeeded";
      const ex = latestExchange(node.correlation?.invocationId);
      const durationMs = ex?.metrics?.wallTimeMs ?? node.durationMs ?? undefined;
      const durationText = formatEventDuration(durationMs);
      const chipId = `chip:${node.id}`;
      const rowId = `row:${node.id}`;
      rail.push({
        id: chipId,
        stageKey: "decision",
        label: "Decision",
        status,
        statusGlyph: STORY_STATUS_GLYPH[status],
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(durationText ? { durationText } : {}),
        firstRowId: rowId,
      });

      const template =
        status === "running"
          ? "Choosing a workflow…"
          : status !== "succeeded"
            ? node.summary || (status === "stopped" ? "Stopped before a workflow was selected" : "Decision failed")
            : workflowDisplay
              ? `[${workflowDisplay}] workflow selected`
              : "Workflow selected";
      const parsed = parseStorySegments(template);
      const actor = makeAgentActor("decision", "chooses a workflow for the request");
      const boundary = { node, chipId, rowId, status };
      pushAgentBoundary("agent_dispatch", boundary);
      pushRow({
        id: rowId,
        nodeId: node.id,
        stageChipId: chipId,
        actor,
        label: "Decision",
        status,
        statusGlyph: STORY_STATUS_GLYPH[status],
        message: parsed.message,
        segments: parsed.segments,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(durationText ? { durationText } : {}),
        phase: "paired",
        causalLinks: {},
        provenance: {
          ...(node.correlation?.workflowId ? { workflowId: node.correlation.workflowId } : {}),
          ...(node.correlation?.invocationId ? { invocationId: node.correlation.invocationId } : {}),
          ...(node.correlation?.modelProfileId ? { modelProfileId: node.correlation.modelProfileId } : {}),
        },
        inspector: buildModelInspector(node, actor, ex, ex ? (inspection?.detailsStatus ?? "available") : detailsStatus, {}),
      });
      pushAgentBoundary("agent_return", boundary);
      continue;
    }

    if (node.kind === "step") {
      const stepId = (node.correlation?.stepId ?? node.label).toLowerCase();
      if (stepId === "route") {
        // Controller route transition: sets branchLabelBefore for the next stage chip and emits a controller Route row
        const nextStep = sortedNodes.find(
          (candidate) =>
            candidate.kind === "step" &&
            candidate.order > node.order &&
            (candidate.correlation?.stepId ?? candidate.label).toLowerCase() !== "route",
        );
        const nextStepId = (nextStep?.correlation?.stepId ?? nextStep?.label ?? "").toLowerCase();
        const branch = nextStepId.startsWith("local")
          ? "local"
          : nextStepId.startsWith("web")
            ? "web"
            : nextStepId.includes("clarify")
              ? "clarify"
              : nextStepId.includes("direct")
                ? "direct"
                : nextStepId.includes("save-new")
                  ? "create_note"
                  : nextStepId || undefined;
        if (branch === "local" || branch === "web") {
          pendingBranchLabel = branch;
        }
        const rowId = `row:${node.id}`;
        const template = branch ? `[${branch}] branch selected` : node.summary || "Branch selected";
        const parsed = parseStorySegments(template);
        const actor = makeControllerActor("Route", "selects the next workflow branch from the assessment");
        pushRow({
          id: rowId,
          nodeId: node.id,
          actor,
          label: "Route",
          status: "succeeded",
          statusGlyph: STORY_STATUS_GLYPH.succeeded,
          message: parsed.message,
          segments: parsed.segments,
          ...(node.durationMs !== undefined
            ? {
                durationMs: node.durationMs,
                durationText: formatEventDuration(node.durationMs),
              }
            : {}),
          phase: "paired",
          causalLinks: {},
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            ...(node.correlation?.workflowId ? { workflowId: node.correlation.workflowId } : {}),
            ...(node.correlation?.definitionVersion !== undefined ? { definitionVersion: node.correlation.definitionVersion } : {}),
            ...(node.correlation?.definitionHash ? { definitionHash: node.correlation.definitionHash } : {}),
            ...(node.correlation?.stepId ? { stepId: node.correlation.stepId } : {}),
            stepRunId: node.id,
          },
          inspector: buildCommandInspector(node, "controller", undefined, {
            branch,
            targetStep: nextStepId,
            node,
          }),
        });
        continue;
      }

      const childCalls = sortedNodes.filter((c) => c.kind === "call" && c.parentId === node.id);
      const chipStatus = statusSymbolForStage(node, childCalls);
      const ex = latestExchange(node.correlation?.invocationId);
      const startEx = firstExchange(node.correlation?.invocationId);
      const durationMs = node.durationMs ?? ex?.metrics?.wallTimeMs ?? undefined;
      const durationText = formatEventDuration(durationMs);
      const displayLabel = stepId === "assess" ? "Assessment" : node.label;
      const chipId = `chip:${node.id}`;
      const startRowId = `row:${node.id}`;
      rail.push({
        id: chipId,
        stageKey: stepId,
        label: displayLabel,
        status: chipStatus,
        statusGlyph: STORY_STATUS_GLYPH[chipStatus],
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(durationText ? { durationText } : {}),
        ...(pendingBranchLabel ? { branchLabelBefore: pendingBranchLabel } : {}),
        firstRowId: startRowId,
      });
      const consumedBranch = pendingBranchLabel;
      pendingBranchLabel = undefined;

      const role = inferAgentRole(node);
      const purpose =
        stepId === "assess"
          ? "determines whether local, web, or direct knowledge is required"
          : stepId === "operation"
            ? "chooses the note operation to perform"
            : stepId === "write-body"
              ? "drafts the note body before saving"
              : stepId === "save-new"
                ? "invokes deterministic commands to create the note"
                : stepId.includes("synthesize")
                  ? "synthesizes a grounded answer from lookup receipts"
                  : stepId.includes("lookup") || stepId === "operate"
                    ? "discovers and invokes deterministic host commands"
                    : "composes a conversational response";
      const actor = makeAgentActor(role, purpose);
      const boundary = { node, chipId, rowId: startRowId, status: chipStatus };
      pushAgentBoundary("agent_dispatch", boundary);

      // Determine the stage's initial/agent row message
      const nextStage = sortedNodes.find(
        (n) => n.kind === "step" && n.order > node.order && (n.correlation?.stepId ?? n.label).toLowerCase() !== "route",
      );
      const nextStageId = (nextStage?.correlation?.stepId ?? nextStage?.label ?? "").toLowerCase();
      let agentRowTemplate = `${displayLabel} completed`;
      if (chipStatus === "running") {
        agentRowTemplate = `${displayLabel} in progress…`;
      } else if (stepId === "assess") {
        // The choice is the branch the controller actually took next; before that is recorded, say nothing more.
        agentRowTemplate = nextStageId.startsWith("local")
          ? "Local information required"
          : nextStageId.startsWith("web")
            ? "Web information required"
            : nextStageId.includes("clarify")
              ? "Clarification required"
              : nextStageId.includes("direct")
                ? "Direct answer selected"
                : node.summary || "Assessment completed";
      } else if (stepId === "operation") {
        agentRowTemplate = nextStage
          ? `[${nextStageId === "save-new" ? "Create new note" : nextStage.label}] selected`
          : node.summary || "Operation chosen";
      } else if (stepId === "write-body") {
        agentRowTemplate = "Note body prepared";
      } else if (stepId === "save-new") {
        agentRowTemplate = "Note creation requested";
      } else if (stepId === "local-lookup") {
        agentRowTemplate = "Commander prepared a local search";
      } else if (stepId === "web-lookup") {
        agentRowTemplate = "Commander prepared a web search";
      } else if (stepId === "operate") {
        agentRowTemplate = "Commander began operation";
      } else if (stepId.includes("synthesize")) {
        agentRowTemplate = "Draft answer written";
      } else if (stepId === "direct-reply") {
        agentRowTemplate =
          chipStatus === "timed_out" ? node.summary || "Conversational invocation reached its time limit" : "Direct answer composed";
      } else if (stepId === "clarify-reply") {
        agentRowTemplate = "Clarifying response composed";
      } else if (consumedBranch) {
        agentRowTemplate = `${displayLabel} (${consumedBranch})`;
      }

      const isCitationRejection = node.reasonCode === "citation_check_rejected" || node.reasonCode === "answer_check_rejected";
      const isProblemStage = chipStatus === "failed" || chipStatus === "timed_out" || chipStatus === "warning" || chipStatus === "stopped";
      // A stage with calls (or a rejected draft) keeps a start row; its cause is a separate terminal row.
      // A single-invocation stage that failed is one row that says what happened.
      const hasSeparateTerminalRow = isProblemStage && (childCalls.length > 0 || isCitationRejection);
      if (isProblemStage && !hasSeparateTerminalRow) {
        agentRowTemplate = node.summary || `${displayLabel} did not complete`;
      } else if (hasSeparateTerminalRow && agentRowTemplate === `${displayLabel} completed`) {
        agentRowTemplate = `${displayLabel} started`;
      }

      const initialRowStatus: StoryStatusSymbol = hasSeparateTerminalRow ? "succeeded" : chipStatus;

      const parsedStart = parseStorySegments(agentRowTemplate);
      pushRow({
        id: startRowId,
        nodeId: node.id,
        stageChipId: chipId,
        actor,
        label: displayLabel,
        status: initialRowStatus,
        statusGlyph: STORY_STATUS_GLYPH[initialRowStatus],
        message: parsedStart.message,
        segments: parsedStart.segments,
        ...(!hasSeparateTerminalRow && durationMs !== undefined ? { durationMs, durationText } : {}),
        phase: "paired",
        causalLinks: { parentStageId: chipId },
        provenance: {
          ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
          ...(node.correlation?.workflowId ? { workflowId: node.correlation.workflowId } : {}),
          ...(node.correlation?.definitionVersion !== undefined ? { definitionVersion: node.correlation.definitionVersion } : {}),
          ...(node.correlation?.definitionHash ? { definitionHash: node.correlation.definitionHash } : {}),
          ...(node.correlation?.stepId ? { stepId: node.correlation.stepId } : {}),
          stepRunId: node.id,
          ...(node.correlation?.invocationId ? { invocationId: node.correlation.invocationId } : {}),
          ...(node.correlation?.modelProfileId ? { modelProfileId: node.correlation.modelProfileId } : {}),
        },
        inspector: buildModelInspector(
          node,
          actor,
          hasSeparateTerminalRow ? startEx : ex,
          ex ? (inspection?.detailsStatus ?? "available") : detailsStatus,
          {},
        ),
      });
      let terminalRowEmitted = false;

      // Child calls inside this step
      const seenCalls: TraceNode[] = [];
      for (const callNode of childCalls) {
        const callStatus = statusSymbolForCall(callNode);
        const callActor = makeCommandActor(callNode);
        const desc = describeCallRow(callNode, seenCalls);
        const priorAttempt = callNode.correlation?.priorToolCallId
          ? seenCalls.find((c) => c.id === callNode.correlation?.priorToolCallId)
          : undefined;
        const priorAttemptRowId = priorAttempt ? `row:${priorAttempt.id}` : undefined;
        const issuedByStage =
          callNode.correlation?.stepRunId === node.id ||
          (callNode.correlation?.invocationId !== undefined && callNode.correlation.invocationId === node.correlation?.invocationId);

        if (mode === "all-events" && callNode.lifecycle === "finished") {
          const dispatchId = `row:${callNode.id}:dispatch`;
          const dispatchedName = callNode.actionId ?? callNode.toolName ?? callNode.label;
          const dispatchParsed = parseStorySegments(
            callStatus === "rejected" || callStatus === "reused" || callStatus === "skipped"
              ? `Requested [${dispatchedName}]; not dispatched`
              : `Dispatched [${dispatchedName}]`,
          );
          pushRow({
            id: dispatchId,
            nodeId: callNode.id,
            stageChipId: chipId,
            actor: callActor,
            label: desc.label,
            status: "succeeded",
            statusGlyph: STORY_STATUS_GLYPH.succeeded,
            message: dispatchParsed.message,
            segments: dispatchParsed.segments,
            phase: "dispatch",
            causalLinks: {
              parentStageId: chipId,
              ...(priorAttemptRowId ? { priorAttemptRowId } : {}),
            },
            provenance: {
              ...(callNode.correlation?.executionId ? { executionId: callNode.correlation.executionId } : {}),
              ...(callNode.correlation?.stepRunId ? { stepRunId: callNode.correlation.stepRunId } : {}),
              toolCallId: callNode.id,
            },
            inspector: buildCommandInspector(callNode, "command", priorAttemptRowId),
          });
        }

        const parsedCall = parseStorySegments(desc.template);
        const callDurationText = formatEventDuration(callNode.durationMs);
        pushRow({
          id: `row:${callNode.id}`,
          nodeId: callNode.id,
          stageChipId: chipId,
          actor: callActor,
          label: desc.label,
          status: callStatus,
          statusGlyph: STORY_STATUS_GLYPH[callStatus],
          message: parsedCall.message,
          segments: parsedCall.segments,
          ...(callNode.durationMs !== undefined ? { durationMs: callNode.durationMs } : {}),
          ...(callDurationText ? { durationText: callDurationText } : {}),
          phase: mode === "all-events" ? "return" : "paired",
          causalLinks: {
            parentStageId: chipId,
            ...(priorAttemptRowId ? { priorAttemptRowId } : {}),
            ...(issuedByStage ? { requestedByRowId: startRowId } : {}),
          },
          provenance: {
            ...(callNode.correlation?.executionId ? { executionId: callNode.correlation.executionId } : {}),
            ...(callNode.correlation?.workflowId ? { workflowId: callNode.correlation.workflowId } : {}),
            ...(callNode.correlation?.definitionVersion !== undefined ? { definitionVersion: callNode.correlation.definitionVersion } : {}),
            ...(callNode.correlation?.definitionHash ? { definitionHash: callNode.correlation.definitionHash } : {}),
            ...(callNode.correlation?.stepId ? { stepId: callNode.correlation.stepId } : {}),
            ...(callNode.correlation?.stepRunId ? { stepRunId: callNode.correlation.stepRunId } : {}),
            ...(callNode.correlation?.invocationId ? { invocationId: callNode.correlation.invocationId } : {}),
            toolCallId: callNode.id,
            ...(callNode.correlation?.receiptId ? { receiptId: callNode.correlation.receiptId } : {}),
            ...(callNode.correlation?.attemptId ? { attemptId: callNode.correlation.attemptId } : {}),
          },
          inspector: buildCommandInspector(callNode, "command", priorAttemptRowId),
        });
        seenCalls.push(callNode);
      }

      // Append terminal stage / controller rows when a step ended with guard, citation check, decode error, pre-limit, or timeout
      const hasNoProgress =
        node.reasonCode === "no_progress" ||
        childCalls.some((c) => c.reasonCode === "guard_blocked") ||
        (node.summary !== undefined && /no progress/i.test(node.summary));
      if (hasNoProgress) {
        terminalRowEmitted = true;
        const guardId = `row:${node.id}:guard`;
        const guardActor = makeControllerActor("Guard", "stops repeated tool requests when no new progress is made");
        const guardParsed = parseStorySegments(`${displayLabel} stopped: no progress`);
        pushRow({
          id: guardId,
          nodeId: node.id,
          stageChipId: chipId,
          actor: guardActor,
          label: "Guard",
          status: "failed",
          statusGlyph: STORY_STATUS_GLYPH.failed,
          message: guardParsed.message,
          segments: guardParsed.segments,
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildCommandInspector(node, "controller", undefined, {
            terminal: true,
            guard: "repeat_no_progress",
            step: displayLabel,
            summary: node.summary ?? `${displayLabel} stopped: no progress`,
          }),
        });
      }

      const substitutionEvent = traceEvents.find(
        (ev) =>
          ev.kind === "controller_decision" &&
          isRecordData(ev.payload) &&
          ev.payload.stepId === stepId &&
          (ev.payload.check === "citation_check" || ev.payload.check === "answer_check"),
      );
      if (isCitationRejection || substitutionEvent !== undefined) {
        terminalRowEmitted = true;
        const subData = substitutionEvent && isRecordData(substitutionEvent.payload) ? substitutionEvent.payload : undefined;
        const reasonText =
          typeof subData?.reason === "string"
            ? subData.reason
            : node.summary
              ? node.summary.replace(/^Draft rejected:\s*/i, "").replace(/;\s*verified source list used instead\.?$/i, "")
              : "unverified URL cited";
        const citeId = `row:${node.id}:citation-check`;
        const checkLabel =
          node.reasonCode === "answer_check_rejected" || subData?.check === "answer_check" ? "Answer check" : "Citation check";
        const citeActor = makeControllerActor(checkLabel, "checks the reply against requested fields and verified lookup facts");
        const citeParsed = parseStorySegments(`Draft rejected: ${reasonText}; verified source list used instead`);
        pushRow({
          id: citeId,
          nodeId: node.id,
          stageChipId: chipId,
          actor: citeActor,
          label: checkLabel,
          status: "rejected",
          statusGlyph: STORY_STATUS_GLYPH.rejected,
          message: citeParsed.message,
          segments: citeParsed.segments,
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildCommandInspector(node, "controller", undefined, {
            check: "citation_check",
            reason: reasonText,
            ...(subData ? { details: subData } : {}),
          }),
        });
      }

      if (hasSeparateTerminalRow && node.summary !== undefined && /could not decode a tool call/i.test(node.summary)) {
        terminalRowEmitted = true;
        const decodeId = `row:${node.id}:decode-error`;
        const decodeParsed = parseStorySegments("Model tool call could not be decoded; not retried");
        pushRow({
          id: decodeId,
          nodeId: node.id,
          stageChipId: chipId,
          actor,
          label: displayLabel,
          status: "failed",
          statusGlyph: STORY_STATUS_GLYPH.failed,
          message: decodeParsed.message,
          segments: decodeParsed.segments,
          ...(durationMs !== undefined ? { durationMs, durationText } : {}),
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildModelInspector(node, actor, ex, ex ? (inspection?.detailsStatus ?? "available") : detailsStatus, {}),
        });
      } else if (hasSeparateTerminalRow && node.summary !== undefined && /stopped before its hard limit/i.test(node.summary)) {
        terminalRowEmitted = true;
        const limitId = `row:${node.id}:prelimit`;
        const limitActor = makeControllerActor("Pre-limit", "closes the step before reaching the hard turn limit");
        const limitParsed = parseStorySegments("Execution stopped before its hard limit");
        pushRow({
          id: limitId,
          nodeId: node.id,
          stageChipId: chipId,
          actor: limitActor,
          label: "Pre-limit",
          status: "failed",
          statusGlyph: STORY_STATUS_GLYPH.failed,
          message: limitParsed.message,
          segments: limitParsed.segments,
          ...(durationMs !== undefined ? { durationMs, durationText } : {}),
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildCommandInspector(node, "controller", undefined, {
            reasonCode: "prelimit_closed",
            summary: node.summary,
          }),
        });
      } else if (
        hasSeparateTerminalRow &&
        (node.reasonCode === "model_timeout" || (node.summary !== undefined && /reached its time limit/i.test(node.summary)))
      ) {
        terminalRowEmitted = true;
        const timeoutId = `row:${node.id}:timeout`;
        const timeoutParsed = parseStorySegments(node.summary || `The ${role} invocation reached its time limit`);
        pushRow({
          id: timeoutId,
          nodeId: node.id,
          stageChipId: chipId,
          actor,
          label: displayLabel,
          status: "timed_out",
          statusGlyph: STORY_STATUS_GLYPH.timed_out,
          message: timeoutParsed.message,
          segments: timeoutParsed.segments,
          ...(durationMs !== undefined ? { durationMs, durationText } : {}),
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildModelInspector(node, actor, ex, ex ? (inspection?.detailsStatus ?? "available") : detailsStatus, {}),
        });
      }
      if (hasSeparateTerminalRow && !terminalRowEmitted && chipStatus !== "warning") {
        const endId = `row:${node.id}:terminal`;
        const endParsed = parseStorySegments(node.summary || `${displayLabel} did not complete`);
        pushRow({
          id: endId,
          nodeId: node.id,
          stageChipId: chipId,
          actor,
          label: displayLabel,
          status: chipStatus,
          statusGlyph: STORY_STATUS_GLYPH[chipStatus],
          message: endParsed.message,
          segments: endParsed.segments,
          ...(durationMs !== undefined ? { durationMs, durationText } : {}),
          phase: "paired",
          causalLinks: { parentStageId: chipId },
          provenance: {
            ...(node.correlation?.executionId ? { executionId: node.correlation.executionId } : {}),
            stepRunId: node.id,
          },
          inspector: buildModelInspector(node, actor, ex, ex ? (inspection?.detailsStatus ?? "available") : detailsStatus, {}),
        });
      }
      pushAgentBoundary("agent_return", boundary);
      continue;
    }

    if (node.kind === "reply") {
      if (node.outcome === "cancelled") {
        const stopId = `row:${node.id}:user-stop`;
        const stopActor = makeControllerActor("Stop", "records user cancellation of the active turn");
        const stopParsed = parseStorySegments("You stopped this reply");
        pushRow({
          id: stopId,
          nodeId: node.id,
          actor: stopActor,
          label: "User stop",
          status: "stopped",
          statusGlyph: STORY_STATUS_GLYPH.stopped,
          message: stopParsed.message,
          segments: stopParsed.segments,
          phase: "paired",
          causalLinks: {},
          provenance: {},
          inspector: buildCommandInspector(node, "controller", undefined, {
            code: "turn_cancelled",
            summary: "You stopped this reply.",
          }),
        });
      }

      // A rejected Responder reply is a controller substitution at its source, with the recorded reason.
      const presentationSubstitution = traceEvents.find(
        (ev) => ev.kind === "controller_decision" && isRecordData(ev.payload) && ev.payload.check === "presentation",
      );
      if (presentationSubstitution && isRecordData(presentationSubstitution.payload) && node.lifecycle !== "running") {
        const reason =
          typeof presentationSubstitution.payload.reason === "string" ? presentationSubstitution.payload.reason : "reply rejected";
        const checkParsed = parseStorySegments(`Reply draft rejected: ${reason}; receipt summary used instead`);
        pushRow({
          id: `row:${node.id}:presentation-check`,
          nodeId: node.id,
          actor: makeControllerActor("Reply check", "verifies the composed reply against the execution receipts"),
          label: "Reply check",
          status: "rejected",
          statusGlyph: STORY_STATUS_GLYPH.rejected,
          message: checkParsed.message,
          segments: checkParsed.segments,
          phase: "paired",
          causalLinks: {},
          provenance: {},
          inspector: buildCommandInspector(node, "controller", undefined, presentationSubstitution.payload),
        });
      }
      const anyFailedStage = rail.some((c) => c.status === "failed" || c.status === "timed_out");
      const anyCitationFallback = rows.some((r) => (r.label === "Citation check" || r.label === "Answer check") && r.status === "rejected");
      const hasMutationReceipt = sortedNodes.some(
        (n) => n.kind === "call" && n.effect === "completed" && n.activity === "change" && n.outcome === "succeeded",
      );
      const explicitProducer = node.correlation?.agentId;
      const isControllerReply =
        explicitProducer === "controller" ||
        anyFailedStage ||
        anyCitationFallback ||
        presentationSubstitution !== undefined ||
        node.outcome === "cancelled";

      const chipId = `chip:${node.id}`;
      const replyRowId = `row:${node.id}`;
      const replyStatus: StoryStatusSymbol =
        node.lifecycle === "running"
          ? "running"
          : node.reasonCode === "turn_interrupted" || presentationSubstitution !== undefined
            ? "warning"
            : "succeeded";

      rail.push({
        id: chipId,
        stageKey: "reply",
        label: "Reply",
        status: replyStatus,
        statusGlyph: STORY_STATUS_GLYPH[replyStatus],
        firstRowId: replyRowId,
      });

      const replyActor = isControllerReply
        ? makeControllerActor("Reply", "delivers deterministic fallback or status notice")
        : workflowId === "conversational"
          ? makeAgentActor("conversational", "delivers the conversational response")
          : makeAgentActor("writer", "composes the user-facing reply from the execution receipt");

      const replyTemplate =
        replyStatus === "running"
          ? "Composing reply…"
          : node.reasonCode === "turn_interrupted"
            ? "Interrupted work needs review"
            : anyCitationFallback
              ? "Verified source list delivered"
              : presentationSubstitution !== undefined
                ? "Deterministic receipt summary delivered"
                : anyFailedStage
                  ? "Failure notice delivered"
                  : hasMutationReceipt
                    ? "Reply composed from the creation receipt"
                    : "Reply delivered";
      const replyParsed = parseStorySegments(replyTemplate);
      const boundary = { node, chipId, rowId: replyRowId, status: replyStatus };
      pushAgentBoundary("agent_dispatch", boundary);
      pushRow({
        id: replyRowId,
        nodeId: node.id,
        stageChipId: chipId,
        actor: replyActor,
        label: "Reply",
        status: replyStatus,
        statusGlyph: STORY_STATUS_GLYPH[replyStatus],
        message: replyParsed.message,
        segments: replyParsed.segments,
        phase: "paired",
        causalLinks: { parentStageId: chipId },
        provenance: {},
        inspector: isControllerReply
          ? buildCommandInspector(node, "controller", undefined)
          : (() => {
              const replyEx = latestExchange(node.correlation?.invocationId);
              return buildModelInspector(
                node,
                replyActor,
                replyEx,
                replyEx ? (inspection?.detailsStatus ?? "available") : detailsStatus,
                {},
              );
            })(),
      });
      pushAgentBoundary("agent_return", boundary);
    }
  }

  // Handle orphan top-level calls (when no step stage existed)
  for (const callNode of sortedNodes.filter((n) => n.kind === "call" && !rows.some((r) => r.nodeId === n.id))) {
    const callStatus = statusSymbolForCall(callNode);
    const callActor = makeCommandActor(callNode);
    const desc = describeCallRow(callNode, []);
    const parsedCall = parseStorySegments(desc.template);
    pushRow({
      id: `row:${callNode.id}`,
      nodeId: callNode.id,
      actor: callActor,
      label: desc.label,
      status: callStatus,
      statusGlyph: STORY_STATUS_GLYPH[callStatus],
      message: parsedCall.message,
      segments: parsedCall.segments,
      ...(callNode.durationMs !== undefined
        ? {
            durationMs: callNode.durationMs,
            durationText: formatEventDuration(callNode.durationMs),
          }
        : {}),
      phase: "paired",
      causalLinks: {},
      provenance: { toolCallId: callNode.id },
      inspector: buildCommandInspector(callNode, "command", undefined),
    });
  }

  // Wire inspector requestedBy / consumedBy labels after all rows are linked
  const rowById = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows) {
    if (row.inspector.kind === "model") {
      const reqRow = row.causalLinks.requestedByRowId ? rowById.get(row.causalLinks.requestedByRowId) : undefined;
      const conRow = row.causalLinks.consumedByRowId ? rowById.get(row.causalLinks.consumedByRowId) : undefined;
      if (reqRow) {
        row.inspector.requestedByRowId = reqRow.id;
        row.inspector.requestedByLabel = `${reqRow.label} (${reqRow.actor.name})`;
      }
      if (conRow) {
        row.inspector.consumedByRowId = conRow.id;
        row.inspector.consumedByLabel = `${conRow.label} (${conRow.actor.name})`;
      }
    }
  }

  const overallDurationMs = options?.now !== undefined ? liveWorkMs(trace, options.now) : trace.summary.workMs;
  const overallDurationText = overallDurationMs !== undefined ? formatWorkDuration(overallDurationMs) : undefined;

  const verdict = computeTaskVerdict(trace, rail, rows, overallDurationMs, overallDurationText);

  const defaultExpanded =
    trace.readiness !== "ready" ||
    verdict.verdict === "Failed" ||
    verdict.verdict === "Incomplete" ||
    verdict.verdict === "Stopped" ||
    verdict.verdict === "Waiting";

  return {
    turnId: trace.turnId,
    mode,
    readiness: trace.readiness,
    defaultExpanded,
    rail,
    verdict,
    rows,
  };
}

function isRecordData(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function computeTaskVerdict(
  trace: ExecutionTrace,
  rail: readonly StageRailChip[],
  rows: readonly StoryRow[],
  overallDurationMs: number | undefined,
  overallDurationText: string | undefined,
): TaskVerdict {
  const timingProps = {
    ...(overallDurationMs !== undefined ? { overallDurationMs } : {}),
    ...(overallDurationText ? { overallDurationText } : {}),
  };

  if (trace.readiness !== "ready") {
    const runningRow = [...rows].reverse().find((r) => r.status === "running");
    return {
      verdict: "Running",
      ...(runningRow
        ? {
            activeDescription: runningRow.message,
            activeSegments: runningRow.segments,
            causalRowId: runningRow.id,
          }
        : {}),
      ...timingProps,
    };
  }

  if (rail.some((c) => c.status === "waiting") || rows.some((r) => r.status === "waiting") || Boolean(trace.question)) {
    const waitingRow = rows.find((r) => r.status === "waiting");
    return {
      verdict: "Waiting",
      reason: trace.question ? "clarification" : "approval required",
      ...(waitingRow ? { causalRowId: waitingRow.id } : {}),
      ...timingProps,
    };
  }

  const interruptedReply = trace.nodes.find((node) => node.kind === "reply" && node.reasonCode === "turn_interrupted");
  if (interruptedReply) {
    return {
      verdict: "Incomplete",
      reason: "interrupted by restart",
      causalRowId: `row:${interruptedReply.id}`,
      ...timingProps,
    };
  }

  const citationRow = rows.find((r) => r.label === "Citation check" && r.status === "rejected");
  if (citationRow) {
    return {
      verdict: "Incomplete",
      reason: "draft rejected",
      causalRowId: citationRow.id,
      ...timingProps,
    };
  }

  const guardRow = rows.find((r) => r.label === "Guard" && r.status === "failed");
  if (guardRow) {
    const blockedRow = rows.find((r) => r.status === "rejected" && /repeated without new work/i.test(r.message)) ?? guardRow;
    return {
      verdict: "Failed",
      reason: "no progress",
      causalRowId: blockedRow.id,
      ...timingProps,
    };
  }

  const userStopRow = rows.find((r) => r.label === "User stop");
  const timeoutRow = rows.find((r) => r.status === "timed_out");
  if (userStopRow && !timeoutRow) {
    return {
      verdict: "Stopped",
      reason: "user stopped",
      causalRowId: userStopRow.id,
      ...timingProps,
    };
  }

  if (timeoutRow) {
    return {
      verdict: "Failed",
      reason: userStopRow ? "time limit · stopped" : "time limit",
      causalRowId: timeoutRow.id,
      ...timingProps,
    };
  }

  const failedRow = rows.find((r) => r.status === "failed" && r.label !== "Reply");
  if (failedRow) {
    const msg = failedRow.message;
    const reason = /context budget/i.test(msg)
      ? "context budget"
      : /hard limit/i.test(msg)
        ? "hard limit"
        : /could not be decoded|could not decode/i.test(msg)
          ? "why"
          : "why";
    return {
      verdict: "Failed",
      reason,
      causalRowId: failedRow.id,
      ...timingProps,
    };
  }

  const failedChip = rail.find((c) => c.status === "failed" || c.status === "timed_out" || c.status === "stopped");
  const workflowFailed = trace.nodes.some((n) => n.kind === "workflow" && (n.outcome === "failed" || n.outcome === "blocked"));
  if (failedChip || workflowFailed) {
    const causal =
      (failedChip && [...rows].reverse().find((r) => r.stageChipId === failedChip.id && r.status !== "succeeded")) ??
      [...rows].reverse().find((r) => r.status !== "succeeded" && r.label !== "Reply");
    if (failedChip?.status === "stopped" && !workflowFailed) {
      return {
        verdict: "Stopped",
        reason: "stopped",
        ...(causal ? { causalRowId: causal.id } : { causalRowId: failedChip.firstRowId }),
        ...timingProps,
      };
    }
    return {
      verdict: "Failed",
      reason: failedChip?.status === "timed_out" ? "time limit" : "why",
      ...(causal ? { causalRowId: causal.id } : failedChip ? { causalRowId: failedChip.firstRowId } : {}),
      ...timingProps,
    };
  }

  const hasCompletedChange = trace.nodes.some(
    (n) => n.kind === "call" && n.activity === "change" && n.effect === "completed" && n.outcome === "succeeded",
  );
  if (hasCompletedChange) {
    return {
      verdict: "Done",
      ...timingProps,
    };
  }

  return {
    verdict: "Answered",
    ...timingProps,
  };
}

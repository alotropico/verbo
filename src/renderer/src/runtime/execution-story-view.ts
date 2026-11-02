import { backendNoticeSchema } from "@shared/backend-notice";
import type { ExecutionStoryProjection, StageRailChip, StoryRow, StoryStatusSymbol, TaskVerdict } from "@shared/execution-story";
import type { ExecutionTrace } from "@shared/execution-trace";
import type { ExchangeInspection } from "@shared/model-exchange";
import { redactDiagnostics } from "@shared/diagnostic-redaction";

export type StoryMode = ExecutionStoryProjection["mode"];

export type StorySeverity = "success" | "warning" | "error" | "muted" | "info";

export const STORY_STATUS_LABEL: Record<StoryStatusSymbol, string> = {
  running: "Running",
  succeeded: "Succeeded",
  warning: "Warning",
  rejected: "Rejected",
  reused: "Reused",
  timed_out: "Timed out",
  failed: "Failed",
  stopped: "Stopped",
  skipped: "Not attempted",
  waiting: "Waiting",
};

const STATUS_SEVERITY: Record<StoryStatusSymbol, StorySeverity> = {
  running: "info",
  succeeded: "success",
  warning: "warning",
  rejected: "warning",
  reused: "info",
  timed_out: "error",
  failed: "error",
  stopped: "muted",
  skipped: "muted",
  waiting: "info",
};

const VERDICT_SEVERITY: Record<TaskVerdict["verdict"], StorySeverity> = {
  Running: "info",
  Done: "success",
  Answered: "success",
  Incomplete: "warning",
  Failed: "error",
  Stopped: "muted",
  Waiting: "info",
};

export function statusSeverity(status: StoryStatusSymbol): StorySeverity {
  return STATUS_SEVERITY[status];
}

export function verdictSeverity(verdict: TaskVerdict): StorySeverity {
  return VERDICT_SEVERITY[verdict.verdict];
}

export function verdictText(verdict: TaskVerdict): string {
  if (verdict.verdict === "Running") return verdict.activeDescription ?? "Working…";
  return verdict.reason ? `${verdict.verdict} · ${verdict.reason}` : verdict.verdict;
}

/** Problem verdicts open their causal row; a running verdict jumps to the active row. */
export function verdictTarget(verdict: TaskVerdict): { kind: "select" | "jump"; rowId: string } | undefined {
  if (!verdict.causalRowId) return undefined;
  if (verdict.verdict === "Running") return { kind: "jump", rowId: verdict.causalRowId };
  if (verdict.verdict === "Done" || verdict.verdict === "Answered") return undefined;
  return { kind: "select", rowId: verdict.causalRowId };
}

export function formatLiveElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Elapsed text for a running node: its recorded start when present, then the projected
 * duration, then the time the UI first observed it running (live events omit `startedAt`).
 */
export function runningElapsedText(
  trace: ExecutionTrace,
  nodeId: string,
  now: number,
  projected: string | undefined,
  observedAt: (nodeId: string) => number,
): string | undefined {
  const node = trace.nodes.find((candidate) => candidate.id === nodeId);
  if (node?.lifecycle !== "running") return projected;
  if (node.startedAt !== undefined) return formatLiveElapsed(now - node.startedAt);
  return projected ?? formatLiveElapsed(now - observedAt(nodeId));
}

export function storyRowDomId(ownerId: string, rowId: string): string {
  return `story-row-${ownerId}-${rowId}`;
}

export function chipNodeId(chip: StageRailChip, rows: readonly StoryRow[]): string | undefined {
  return rows.find((row) => row.id === chip.firstRowId)?.nodeId;
}

/** Dispatch rows exist only in all-events mode; fall back to their paired row. */
export function resolveRow(rows: readonly StoryRow[], rowId: string | undefined): StoryRow | undefined {
  if (!rowId) return undefined;
  return rows.find((row) => row.id === rowId) ?? rows.find((row) => `${row.id}:dispatch` === rowId);
}

export function adjacentRowIds(rows: readonly StoryRow[], rowId: string): { previous?: string; next?: string } {
  const index = rows.findIndex((row) => row.id === rowId);
  if (index < 0) return {};
  const previous = rows[index - 1]?.id;
  const next = rows[index + 1]?.id;
  return { ...(previous ? { previous } : {}), ...(next ? { next } : {}) };
}

export function rowLabel(rows: readonly StoryRow[], rowId: string | undefined): string | undefined {
  const row = resolveRow(rows, rowId);
  return row ? `${row.label} · ${row.actor.name}` : undefined;
}

export function eventCopyText(row: StoryRow): string {
  return JSON.stringify(
    redactDiagnostics({
      diagnosticView: "redacted",
      label: row.label,
      actor: row.actor.name,
      status: row.status,
      message: row.message,
      ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
      causalLinks: row.causalLinks,
      provenance: row.provenance,
      inspector: row.inspector,
    }),
    null,
    2,
  );
}

export function runCopyText(trace: ExecutionTrace, story: ExecutionStoryProjection): string {
  return JSON.stringify(
    redactDiagnostics({
      diagnosticView: "redacted",
      turnId: story.turnId,
      verdict: story.verdict,
      rail: story.rail,
      rows: story.rows.map((row) => ({
        id: row.id,
        label: row.label,
        actor: row.actor.name,
        status: row.status,
        message: row.message,
        ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
        provenance: row.provenance,
      })),
      trace,
    }),
    null,
    2,
  );
}

/** Incident and turn-stop notices restate causal rows and the task verdict. */
export function noticeRepresentedByStory(data: unknown): boolean {
  const parsed = backendNoticeSchema.safeParse(data);
  if (!parsed.success) return false;
  return parsed.data.id.startsWith("incident:") || parsed.data.code.startsWith("turn_");
}

export type StoryViewState = {
  expanded: boolean;
  /** Any deliberate interaction during this visit; blocks automatic collapse. */
  touched: boolean;
  settled: boolean;
  mode: StoryMode;
  jump?: { rowId: string; sequence: number };
};

export type StoryViewAction =
  | { type: "sync"; readiness: ExecutionStoryProjection["readiness"]; defaultExpanded: boolean }
  | { type: "toggle" }
  | { type: "jump"; rowId: string }
  | { type: "open" }
  | { type: "mode"; mode: StoryMode };

export function initialStoryView(story: Pick<ExecutionStoryProjection, "defaultExpanded" | "readiness">): StoryViewState {
  return {
    expanded: story.defaultExpanded,
    touched: false,
    settled: story.readiness === "ready",
    mode: "story",
  };
}

export function storyViewReducer(state: StoryViewState, action: StoryViewAction): StoryViewState {
  switch (action.type) {
    case "sync": {
      const settled = action.readiness === "ready";
      if (settled === state.settled) return state;
      if (state.touched) return { ...state, settled };
      return { ...state, settled, expanded: settled ? action.defaultExpanded : true };
    }
    case "toggle":
      return { ...state, expanded: !state.expanded, touched: true };
    case "jump":
      return {
        ...state,
        expanded: true,
        touched: true,
        jump: { rowId: action.rowId, sequence: (state.jump?.sequence ?? 0) + 1 },
      };
    case "open":
      return { ...state, expanded: true, touched: true };
    case "mode":
      return state.mode === action.mode ? state : { ...state, mode: action.mode, touched: true };
  }
}

export type StoryInspectorSelection = {
  ownerId: string;
  threadId: string;
  rowId: string;
  story: ExecutionStoryProjection;
  trace: ExecutionTrace;
};

type StoryInspectorState = {
  selection: StoryInspectorSelection | null;
  inspections: ReadonlyMap<string, ExchangeInspection>;
};

export type StoryInspectorStore = {
  getState: () => StoryInspectorState;
  subscribe: (listener: () => void) => () => void;
  open: (selection: StoryInspectorSelection) => void;
  select: (rowId: string) => void;
  sync: (ownerId: string, story: ExecutionStoryProjection, trace: ExecutionTrace) => void;
  close: () => void;
  setInspection: (ownerId: string, inspection: ExchangeInspection) => void;
};

export function createStoryInspectorStore(): StoryInspectorStore {
  let state: StoryInspectorState = { selection: null, inspections: new Map() };
  const listeners = new Set<() => void>();
  const set = (next: StoryInspectorState): void => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open: (selection) => set({ ...state, selection }),
    select: (rowId) => {
      if (!state.selection || state.selection.rowId === rowId) return;
      set({ ...state, selection: { ...state.selection, rowId } });
    },
    sync: (ownerId, story, trace) => {
      const current = state.selection;
      if (current?.ownerId !== ownerId || (current.story === story && current.trace === trace)) return;
      const rowId = resolveRow(story.rows, current.rowId)?.id ?? current.rowId;
      set({ ...state, selection: { ...current, story, trace, rowId } });
    },
    close: () => {
      if (state.selection) set({ ...state, selection: null });
    },
    setInspection: (ownerId, inspection) => {
      const inspections = new Map(state.inspections);
      inspections.set(ownerId, inspection);
      set({ ...state, inspections });
    },
  };
}

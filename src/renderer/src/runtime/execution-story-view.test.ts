import { describe, expect, it } from "vitest";
import type { ChatEvent } from "@shared/chat-ipc";
import { emptyChatProjection, projectChatEvent } from "@shared/chat-projection";
import { projectExecutionStory, type ExecutionStoryProjection } from "@shared/execution-story";
import {
  EXECUTION_STORY_FIXTURES,
  FIXTURE_ACTIVE_LOCAL_LOOKUP,
  FIXTURE_OBSIDIAN_CLI_DOCS,
  FIXTURE_REPEATED_CALL_GUARD,
  FIXTURE_RESTAURANT_COUNT,
  FIXTURE_VERBO_COMMAND_TEST,
  FIXTURE_VERBO_REPO_COMMITS,
} from "@shared/execution-story-fixtures";
import type { ExecutionTrace } from "@shared/execution-trace";
import type { ExchangeInspection } from "@shared/model-exchange";
import { INLINE_ATTACHMENT_LIMIT, inlineAttachmentPreview } from "./attachment-preview";
import {
  adjacentRowIds,
  createStoryInspectorStore,
  eventCopyText,
  formatLiveElapsed,
  initialStoryView,
  noticeRepresentedByStory,
  resolveRow,
  runCopyText,
  runningElapsedText,
  storyViewReducer,
  verdictTarget,
  verdictText,
  type StoryViewAction,
  type StoryViewState,
} from "./execution-story-view";

const EXEC_ID = "90000000-0000-4000-8000-000000000001";
const STEP_RUN_ID = "90000000-0000-4000-8000-000000000002";
const INVOCATION_ID = "90000000-0000-4000-8000-000000000003";

const attribution = {
  executionId: EXEC_ID,
  workflowId: "commander",
  definitionVersion: 2,
  definitionHash: "7c6b5a4938271605",
  stepRunId: STEP_RUN_ID,
  stepId: "operate",
  agentId: "commander",
  invocationId: INVOCATION_ID,
  modelProfileId: "commander",
} as const;

/** Ordered live events for one Commands turn, ending in a clean completion. */
const LIVE_EVENTS: ChatEvent[] = [
  { type: "trace_clock", turnId: "live-turn", workStartedAt: 1000 },
  {
    type: "routing_stage",
    stage: {
      invocationId: INVOCATION_ID,
      agentId: "decision",
      workflowId: "commander",
      state: "succeeded",
      modelProfileId: "decision",
      durationMs: 420,
    },
  },
  {
    type: "execution",
    execution: {
      id: EXEC_ID,
      workflowId: "commander",
      definitionVersion: 2,
      definitionHash: "7c6b5a4938271605",
      revision: 1,
      status: "running",
      branchAnchorId: null,
      currentStepId: "operate",
    },
  },
  { type: "stage", stage: { state: "started", label: "Operate", attribution } },
  {
    type: "tools",
    content: "",
    calls: [{ id: "live-call-1", name: "capabilities.search", arguments: { query: "obsidian" } }],
    attribution,
  },
  {
    type: "tool_result",
    toolCallId: "live-call-1",
    name: "capabilities.search",
    args: { query: "obsidian" },
    startedAt: 1500,
    finishedAt: 1750,
    durationMs: 250,
    result: {
      action: "capabilities.search",
      status: "success",
      summary: "2 command matches.",
      detail: JSON.stringify({ matches: [{ id: "obsidian.create" }, { id: "obsidian.read" }] }),
    },
  },
  { type: "stage", stage: { state: "succeeded", label: "Operate", durationMs: 1200, attribution } },
  {
    type: "trace_clock",
    turnId: "live-turn",
    resultReadyAt: 3200,
    reporting: false,
    stop: "completed",
    replyProducer: "responder",
  },
];

/** Feed events one by one, projecting and syncing the view state exactly as `ExecutionStory` does. */
function runLive(
  events: readonly ChatEvent[],
  interactions: Record<number, StoryViewAction> = {},
): { view: StoryViewState; stories: ExecutionStoryProjection[]; expandedAt: boolean[] } {
  let state = emptyChatProjection();
  let view: StoryViewState | undefined;
  const stories: ExecutionStoryProjection[] = [];
  const expandedAt: boolean[] = [];
  events.forEach((event, index) => {
    state = projectChatEvent(state, event);
    if (!state.trace) return;
    const story = projectExecutionStory(state.trace, {
      mode: view?.mode ?? "story",
      ...(state.trace.readiness !== "ready" ? { now: 1000 + index * 500 } : {}),
    });
    view ??= initialStoryView(story);
    view = storyViewReducer(view, { type: "sync", readiness: story.readiness, defaultExpanded: story.defaultExpanded });
    const interaction = interactions[index];
    if (interaction) view = storyViewReducer(view, interaction);
    stories.push(story);
    expandedAt.push(view.expanded);
  });
  if (!view) throw new Error("No trace was projected");
  return { view, stories, expandedAt };
}

describe("execution story view state", () => {
  it("reveals rows progressively while expanded and auto-collapses after a clean completion", () => {
    const { view, stories, expandedAt } = runLive(LIVE_EVENTS);
    const running = stories.filter((story) => story.readiness !== "ready");
    expect(running.length).toBeGreaterThan(0);
    expect(expandedAt.slice(0, running.length).every(Boolean)).toBe(true);
    const rowCounts = stories.map((story) => story.rows.length);
    expect(rowCounts).toEqual([...rowCounts].sort((left, right) => left - right));
    const midCall = running.flatMap((story) => story.rows).find((row) => row.label === "Catalog search");
    expect(midCall?.status).toBe("running");
    expect(midCall?.message).toBe("Searching commands for obsidian…");
    const final = stories.at(-1);
    expect(final?.verdict.verdict).toBe("Answered");
    expect(final?.rows.find((row) => row.label === "Catalog search")?.id).toBe(midCall?.id);
    expect(view.expanded).toBe(false);
    expect(view.settled).toBe(true);
  });

  it("keeps the story open after completion when the user inspected during the run", () => {
    const { view } = runLive(LIVE_EVENTS, { 4: { type: "open" } });
    expect(view.touched).toBe(true);
    expect(view.expanded).toBe(true);
  });

  it("keeps a manual collapse during the run instead of re-expanding", () => {
    const { view } = runLive(LIVE_EVENTS, { 4: { type: "toggle" } });
    expect(view.expanded).toBe(false);
  });

  it("starts historical runs condensed on success and expanded on failure, incomplete or stop", () => {
    expect(initialStoryView(FIXTURE_VERBO_COMMAND_TEST.story).expanded).toBe(false);
    for (const fixture of [FIXTURE_REPEATED_CALL_GUARD, FIXTURE_OBSIDIAN_CLI_DOCS, FIXTURE_RESTAURANT_COUNT]) {
      expect(initialStoryView(fixture.story).expanded).toBe(true);
    }
    expect(initialStoryView(FIXTURE_ACTIVE_LOCAL_LOOKUP.story)).toMatchObject({ expanded: true, settled: false });
  });

  it("leaves a failed run expanded when it settles", () => {
    const live = initialStoryView({ defaultExpanded: true, readiness: "working" });
    const settled = storyViewReducer(live, {
      type: "sync",
      readiness: "ready",
      defaultExpanded: FIXTURE_REPEATED_CALL_GUARD.story.defaultExpanded,
    });
    expect(settled).toMatchObject({ expanded: true, settled: true, touched: false });
  });

  it("chip jumps expand the story, mark interaction and bump the jump sequence", () => {
    const chip = FIXTURE_VERBO_COMMAND_TEST.story.rail.find((item) => item.label === "Save new");
    expect(chip?.firstRowId).toBeDefined();
    const collapsed = initialStoryView(FIXTURE_VERBO_COMMAND_TEST.story);
    const first = storyViewReducer(collapsed, { type: "jump", rowId: chip!.firstRowId! });
    const second = storyViewReducer(first, { type: "jump", rowId: chip!.firstRowId! });
    expect(first).toMatchObject({ expanded: true, touched: true, jump: { rowId: chip!.firstRowId, sequence: 1 } });
    expect(second.jump?.sequence).toBe(2);
    expect(resolveRow(FIXTURE_VERBO_COMMAND_TEST.story.rows, chip!.firstRowId)?.label).toBe("Save new");
  });
});

describe("rail verdict", () => {
  it("formats verdict text from the projection", () => {
    expect(verdictText(FIXTURE_VERBO_COMMAND_TEST.story.verdict)).toBe("Done");
    expect(verdictText(FIXTURE_REPEATED_CALL_GUARD.story.verdict)).toBe("Failed · no progress");
    expect(verdictText(FIXTURE_OBSIDIAN_CLI_DOCS.story.verdict)).toBe("Incomplete · draft rejected");
    expect(verdictText(FIXTURE_VERBO_REPO_COMMITS.story.verdict)).toBe("Failed · why");
    expect(verdictText(FIXTURE_ACTIVE_LOCAL_LOOKUP.story.verdict)).toBe("Searching Nous for “restaurant”…");
  });

  it("opens the causal row for problem verdicts and only jumps for running ones", () => {
    expect(verdictTarget(FIXTURE_VERBO_COMMAND_TEST.story.verdict)).toBeUndefined();
    for (const fixture of [FIXTURE_REPEATED_CALL_GUARD, FIXTURE_OBSIDIAN_CLI_DOCS, FIXTURE_VERBO_REPO_COMMITS]) {
      const target = verdictTarget(fixture.story.verdict);
      expect(target?.kind).toBe("select");
      const row = resolveRow(fixture.story.rows, target?.rowId);
      expect(row?.status === "failed" || row?.status === "rejected").toBe(true);
    }
    const running = verdictTarget(FIXTURE_ACTIVE_LOCAL_LOOKUP.story.verdict);
    expect(running?.kind).toBe("jump");
    expect(resolveRow(FIXTURE_ACTIVE_LOCAL_LOOKUP.story.rows, running?.rowId)?.label).toBe("File search");
  });

  it("measures running elapsed from start, projection or first observation", () => {
    const { trace, story } = FIXTURE_ACTIVE_LOCAL_LOOKUP;
    const searchRow = story.rows.find((row) => row.label === "File search")!;
    const observedAt = (): number => 4_000;
    expect(runningElapsedText(trace, searchRow.nodeId, 20_000, undefined, observedAt)).toBe("0:16");
    expect(runningElapsedText(trace, searchRow.nodeId, 20_000, "16s", observedAt)).toBe("16s");
    const withStart: ExecutionTrace = {
      ...trace,
      nodes: trace.nodes.map((node) => (node.id === searchRow.nodeId ? { ...node, startedAt: 2_000 } : node)),
    };
    expect(runningElapsedText(withStart, searchRow.nodeId, 20_000, "16s", observedAt)).toBe("0:18");
    const settledRow = story.rows.find((row) => row.label === "Catalog search")!;
    expect(runningElapsedText(trace, settledRow.nodeId, 20_000, "0.2s", observedAt)).toBe("0.2s");
    expect(formatLiveElapsed(125_000)).toBe("2:05");
  });
});

describe("story modes and inspector navigation", () => {
  it("maps all-events dispatch rows back to their paired story row", () => {
    const { story, allEventsStory } = FIXTURE_VERBO_COMMAND_TEST;
    const dispatch = allEventsStory.rows.find((row) => row.phase === "dispatch");
    expect(dispatch).toBeDefined();
    const paired = resolveRow(story.rows, dispatch!.id);
    expect(paired?.nodeId).toBe(dispatch!.nodeId);
    expect(paired?.phase).toBe("paired");
  });

  it("keeps the selection valid across mode switches and live updates", () => {
    const { story, allEventsStory, trace } = FIXTURE_VERBO_COMMAND_TEST;
    const store = createStoryInspectorStore();
    const dispatch = allEventsStory.rows.find((row) => row.phase === "dispatch")!;
    store.open({ ownerId: "m1", threadId: "t1", rowId: dispatch.id, story: allEventsStory, trace });
    store.sync("m1", story, trace);
    expect(store.getState().selection?.rowId).toBe(resolveRow(story.rows, dispatch.id)?.id);
    store.sync("other", allEventsStory, trace);
    expect(store.getState().selection?.story).toBe(story);
  });

  it("walks rows with previous/next and follows causal links", () => {
    const { story, trace } = FIXTURE_VERBO_COMMAND_TEST;
    const store = createStoryInspectorStore();
    const first = story.rows[0]!;
    store.open({ ownerId: "m1", threadId: "t1", rowId: first.id, story, trace });
    expect(adjacentRowIds(story.rows, first.id).previous).toBeUndefined();
    let visited = 1;
    let next = adjacentRowIds(story.rows, first.id).next;
    while (next) {
      store.select(next);
      visited += 1;
      next = adjacentRowIds(story.rows, store.getState().selection!.rowId).next;
    }
    expect(visited).toBe(story.rows.length);
    const reused = story.rows.find((row) => row.status === "reused" && row.label === "Create note")!;
    expect(reused.inspector.kind).toBe("command");
    const prior = reused.inspector.kind === "command" ? reused.inspector.priorAttemptRowId : undefined;
    store.select(prior!);
    expect(resolveRow(story.rows, store.getState().selection!.rowId)?.status).toBe("rejected");
    store.close();
    expect(store.getState().selection).toBeNull();
  });

  it("exposes explicit missing-evidence labels instead of empty panes", () => {
    for (const fixture of EXECUTION_STORY_FIXTURES) {
      for (const row of fixture.story.rows) {
        if (row.inspector.kind === "model") {
          expect(row.inspector.settingsSummary).not.toBe("");
          expect(row.inspector.usageSummary).not.toBe("");
          expect(row.inspector.durationSummary).not.toBe("");
          expect(row.inspector.responseText).not.toBe("");
        } else {
          expect(row.inspector.summary).not.toBe("");
          expect(row.inspector.agentFeedback).not.toBe("");
        }
      }
    }
  });

  it("re-projects with fetched inspection and reports expired telemetry", () => {
    const { trace } = FIXTURE_REPEATED_CALL_GUARD;
    const store = createStoryInspectorStore();
    const inspection: ExchangeInspection = {
      threadId: "t1",
      messageId: "m1",
      detailsStatus: "expired",
      requests: [],
      events: [],
    };
    store.setInspection("m1", inspection);
    const story = projectExecutionStory(trace, { inspection: store.getState().inspections.get("m1")! });
    const model = story.rows.find((row) => row.inspector.kind === "model");
    expect(model?.inspector.kind === "model" && model.inspector.detailsStatus).toBe("expired");
  });

  it("copies an event and the whole run as parseable JSON with redacted evidence", () => {
    const { story, trace } = FIXTURE_OBSIDIAN_CLI_DOCS;
    const citation = story.rows.find((row) => row.label === "Citation check")!;
    const event = JSON.parse(eventCopyText(citation)) as { status: string; inspector: { rawObject: unknown } };
    expect(event.status).toBe("rejected");
    expect(event.inspector.rawObject).toBeDefined();
    const run = JSON.parse(runCopyText(trace, story)) as { rows: unknown[]; trace: { turnId: string } };
    expect(run.rows).toHaveLength(story.rows.length);
    expect(run.trace.turnId).toBe(trace.turnId);
    const sensitive = { ...citation, inspector: { ...citation.inspector, rawObject: { authorization: "Bearer private-copy" } } };
    expect(eventCopyText(sensitive)).not.toContain("private-copy");
    expect(JSON.parse(eventCopyText(sensitive)).diagnosticView).toBe("redacted");
  });
});

describe("legacy notices and attachments", () => {
  it("suppresses notices restated by the story and keeps unrelated ones", () => {
    const base = { origin: "backend", severity: "error", message: "x" } as const;
    expect(noticeRepresentedByStory({ ...base, id: "incident:abc", code: "no_progress" })).toBe(true);
    expect(noticeRepresentedByStory({ ...base, id: "turn:t:cancelled", code: "turn_cancelled" })).toBe(true);
    expect(noticeRepresentedByStory({ ...base, id: "provider", code: "command_progress", severity: "info" })).toBe(false);
    expect(noticeRepresentedByStory({ nonsense: true })).toBe(false);
  });

  it("previews at most three attachments before See all", () => {
    expect(INLINE_ATTACHMENT_LIMIT).toBe(3);
    expect(inlineAttachmentPreview(0)).toEqual({ visible: 0, seeAll: false });
    expect(inlineAttachmentPreview(3)).toEqual({ visible: 3, seeAll: false });
    expect(inlineAttachmentPreview(4)).toEqual({ visible: 3, seeAll: true });
    expect(inlineAttachmentPreview(17)).toEqual({ visible: 3, seeAll: true });
  });
});

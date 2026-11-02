import { describe, expect, it } from "vitest";
import {
  EXECUTION_STORY_FIXTURES,
  FIXTURE_ACTIVE_LOCAL_LOOKUP,
  FIXTURE_METAPHOR_CONTEXT_BUDGET,
  FIXTURE_METAPHOR_TIMEOUT,
  FIXTURE_OBSIDIAN_CLI_DOCS,
  FIXTURE_REPEATED_CALL_GUARD,
  FIXTURE_RESTAURANT_COUNT,
  FIXTURE_VERBO_COMMAND_TEST,
  FIXTURE_VERBO_REPO_COMMITS,
  FIXTURE_VERBO_SEARCH_IMPL,
} from "./execution-story-fixtures";
import { formatCollectionPreview, parseStorySegments, projectExecutionStory } from "./execution-story";
import { emptyChatProjection, projectChatEvent } from "./chat-projection";
import type { ChatEvent } from "./chat-ipc";

describe("execution-story projection and scenario fixtures", () => {
  it("parses bracketed pills into segments and plain message text", () => {
    const parsed = parseStorySegments("Created [verbo-command-test.md] in [Nous]");
    expect(parsed.message).toBe("Created verbo-command-test.md in Nous");
    expect(parsed.segments).toEqual([
      { type: "text", text: "Created " },
      { type: "pill", text: "verbo-command-test.md" },
      { type: "text", text: " in " },
      { type: "pill", text: "Nous" },
    ]);
  });

  it("formats collection previews with one representative item and remaining count", () => {
    expect(formatCollectionPreview("Found", ["bahia-sead-food.md", "two.md", "three.md"])).toBe("Found [bahia-sead-food.md] and 2 more");
    expect(formatCollectionPreview("Found", ["obsidian.create", "obsidian.append"])).toBe("Found [obsidian.create] and 1 more");
  });

  it("projects Wireframe A: active local lookup with ›local› branch and ◌ running rows", () => {
    const { story } = FIXTURE_ACTIVE_LOCAL_LOOKUP;
    expect(story.defaultExpanded).toBe(true);
    expect(story.rail.map((c) => `${c.branchLabelBefore ? `›${c.branchLabelBefore}› ` : ""}${c.label} ${c.statusGlyph}`)).toEqual([
      "Decision ✓",
      "Assessment ✓",
      "›local› Local lookup ◌",
    ]);
    expect(story.verdict.verdict).toBe("Running");
    expect(story.verdict.activeDescription).toBe("Searching Nous for “restaurant”…");
    const fileSearchRow = story.rows.find((r) => r.label === "File search");
    expect(fileSearchRow?.status).toBe("running");
    expect(fileSearchRow?.statusGlyph).toBe("◌");
  });

  it("projects Wireframe B: Verbo Command Test with rejected (⊘) and reused (↺) attempts inside a succeeded (✓) Save new stage", () => {
    const { story, allEventsStory } = FIXTURE_VERBO_COMMAND_TEST;
    expect(story.defaultExpanded).toBe(false);
    expect(story.rail.map((c) => `${c.label} ${c.statusGlyph}`)).toEqual([
      "Decision ✓",
      "Operation ✓",
      "Write body ✓",
      "Save new ✓",
      "Reply ✓",
    ]);
    expect(story.verdict.verdict).toBe("Done");

    const createRows = story.rows.filter((r) => r.label === "Create note");
    expect(createRows.map((r) => `${r.statusGlyph} ${r.message}`)).toEqual([
      "⊘ Rejected: content and contentRef both supplied",
      "↺ Same rejected attempt repeated; nothing executed",
      "✓ Created verbo-command-test.md in Nous",
    ]);
    expect(createRows[1]?.causalLinks.priorAttemptRowId).toBe(createRows[0]?.id);
    expect(createRows[2]?.causalLinks.priorAttemptRowId).toBeUndefined();

    const writeBodyRow = story.rows.find((r) => r.label === "Write body");
    expect(writeBodyRow?.inspector.kind).toBe("model");
    if (writeBodyRow?.inspector.kind === "model") {
      expect(writeBodyRow.inspector.settingsSummary).toContain("temperature 0.2 · thinking off · assigned window 8,192");
      expect(writeBodyRow.inspector.usageSummary).toContain("input 2,800 tokens of 8,192 · output 350 tokens");
      expect(writeBodyRow.inspector.workflowSummary).toContain("obsidian v1 (9f8e7d6c) · step write-body");
    }

    // All-events mode expands completed tool calls into dispatch + return pairs
    expect(allEventsStory.rows.length).toBeGreaterThan(story.rows.length);
    expect(allEventsStory.rows.some((r) => r.phase === "dispatch")).toBe(true);
  });

  it("projects Wireframe C: Verbo repo commits with missing git discovery and ✕ Operate on decode failure", () => {
    const { story } = FIXTURE_VERBO_REPO_COMMITS;
    expect(story.defaultExpanded).toBe(true);
    expect(story.rail.map((c) => `${c.label} ${c.statusGlyph}`)).toEqual(["Decision ✓", "Operate ✕", "Reply ✓"]);
    expect(story.verdict).toMatchObject({
      verdict: "Failed",
      reason: "why",
    });
    const catalogRows = story.rows.filter((r) => r.label === "Catalog search");
    expect(catalogRows.map((r) => r.message)).toEqual(["No command matched git log commits", "No command matched git log"]);
    const decodeRow = story.rows.find((r) => /could not be decoded/i.test(r.message));
    expect(decodeRow?.status).toBe("failed");
    expect(story.verdict.causalRowId).toBe(decodeRow?.id);
  });

  it("projects Wireframe D: Repeated-call guard blocks 3rd call (⊘), emits controller Guard row (✕), and marks Operate ✕", () => {
    const { story } = FIXTURE_REPEATED_CALL_GUARD;
    expect(story.defaultExpanded).toBe(true);
    expect(story.rail.map((c) => `${c.label} ${c.statusGlyph}`)).toEqual(["Decision ✓", "Operate ✕", "Reply ✓"]);
    expect(story.verdict).toMatchObject({
      verdict: "Failed",
      reason: "no progress",
    });
    const searchRows = story.rows.filter((r) => r.label === "Catalog search");
    expect(searchRows.map((r) => `${r.statusGlyph} ${r.message}`)).toEqual([
      "✓ Found some.command and 2 more",
      "↺ Reused previous result; search did not run again",
      "⊘ Blocked: same request repeated without new work",
    ]);
    const guardRow = story.rows.find((r) => r.label === "Guard");
    expect(guardRow?.actor.kind).toBe("controller");
    expect(guardRow?.statusGlyph).toBe("✕");
    expect(guardRow?.message).toBe("Operate stopped: no progress");
  });

  it("projects Wireframe E: Obsidian CLI Docs with partial web searches (⚠), Web lookup ✓, Citation check ⊘, Web synthesize ⚠, and Incomplete · draft rejected", () => {
    const { story } = FIXTURE_OBSIDIAN_CLI_DOCS;
    expect(story.defaultExpanded).toBe(true);
    expect(story.rail.map((c) => `${c.branchLabelBefore ? `›${c.branchLabelBefore}› ` : ""}${c.label} ${c.statusGlyph}`)).toEqual([
      "Decision ✓",
      "Assessment ✓",
      "›web› Web lookup ✓",
      "Web synthesize ⚠",
      "Reply ✓",
    ]);
    expect(story.verdict).toMatchObject({
      verdict: "Incomplete",
      reason: "draft rejected",
    });
    const webSearchRows = story.rows.filter((r) => r.label === "Web search");
    expect(webSearchRows.map((r) => `${r.statusGlyph} ${r.message}`)).toEqual([
      "⚠ Found Obsidian CLI - Obsidian Help and 4 more; DuckDuckGo unavailable (CAPTCHA)",
      "⚠ Found Obsidian CLI - Obsidian Help and 4 more, 3 seen earlier; DuckDuckGo unavailable (CAPTCHA)",
    ]);
    const citationRow = story.rows.find((r) => r.label === "Citation check");
    expect(citationRow?.actor.kind).toBe("controller");
    expect(citationRow?.statusGlyph).toBe("⊘");
    expect(citationRow?.message).toContain(
      "Draft rejected: unverified URL cited (https://help.obsidian.md/cli); verified source list used instead",
    );
  });

  it("projects Restaurant Count (Export 2): preserves both Commander time limit (◷) and User stop (■) without letting child searches turn Local lookup green", () => {
    const { story } = FIXTURE_RESTAURANT_COUNT;
    const localLookupChip = story.rail.find((c) => c.label === "Local lookup");
    expect(localLookupChip?.status).toBe("timed_out");
    expect(localLookupChip?.statusGlyph).toBe("◷");
    const fileSearchRow = story.rows.find((r) => r.label === "File search");
    expect(fileSearchRow?.message).toBe("Found bahia-sead-food.md and 16 more");
    expect(story.rows.some((r) => r.label === "User stop" && r.statusGlyph === "■")).toBe(true);
    expect(story.verdict).toMatchObject({
      verdict: "Failed",
      reason: "time limit · stopped",
    });
  });

  it("projects Metaphor timeout, Metaphor context budget, and Verbo search impl fixtures accurately", () => {
    expect(FIXTURE_METAPHOR_TIMEOUT.story.verdict).toMatchObject({
      verdict: "Failed",
      reason: "time limit",
    });
    expect(FIXTURE_METAPHOR_CONTEXT_BUDGET.story.verdict).toMatchObject({
      verdict: "Failed",
      reason: "context budget",
    });
    const unknownToolRow = FIXTURE_VERBO_SEARCH_IMPL.story.rows.find((r) => r.label === "files.scopes");
    expect(unknownToolRow?.statusGlyph).toBe("⊘");
    expect(unknownToolRow?.message).toContain("is not a direct tool");
    expect(EXECUTION_STORY_FIXTURES).toHaveLength(9);
  });

  it("drives a simulated live frontend event consumer through incremental updates and persisted reload", () => {
    const execId = "90000000-0000-4000-8000-000000000099";
    const stepRunId = "90000000-0000-4000-8000-000000000098";
    const invId = "90000000-0000-4000-8000-000000000097";
    const events: ChatEvent[] = [
      {
        type: "trace_clock",
        turnId: "live-turn-1",
        workStartedAt: 1000,
      },
      {
        type: "routing_stage",
        stage: {
          invocationId: invId,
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
          id: execId,
          workflowId: "commander",
          definitionVersion: 2,
          definitionHash: "7c6b5a4938271605",
          revision: 1,
          status: "running",
          branchAnchorId: null,
          currentStepId: "operate",
        },
      },
      {
        type: "stage",
        stage: {
          state: "started",
          label: "Operate",
          attribution: {
            executionId: execId,
            workflowId: "commander",
            definitionVersion: 2,
            definitionHash: "7c6b5a4938271605",
            stepRunId,
            stepId: "operate",
            agentId: "commander",
            invocationId: invId,
            modelProfileId: "commander",
          },
        },
      },
      {
        type: "tools",
        content: "",
        calls: [
          {
            id: "live-call-1",
            name: "capabilities.search",
            arguments: { query: "obsidian" },
          },
        ],
        attribution: {
          executionId: execId,
          workflowId: "commander",
          definitionVersion: 2,
          definitionHash: "7c6b5a4938271605",
          stepRunId,
          stepId: "operate",
          agentId: "commander",
          invocationId: invId,
          modelProfileId: "commander",
        },
      },
    ];

    let state = emptyChatProjection();
    for (const ev of events) {
      state = projectChatEvent(state, ev);
    }
    expect(state.trace).toBeDefined();
    const midStory = projectExecutionStory(state.trace!, { now: 3000 });
    expect(midStory.readiness).toBe("working");
    expect(midStory.rail.map((c) => `${c.label} ${c.statusGlyph}`)).toEqual(["Decision ✓", "Operate ◌"]);
    expect(midStory.rows.find((r) => r.label === "Catalog search")?.statusGlyph).toBe("◌");

    // Settle tool call and complete turn
    const completionEvents: ChatEvent[] = [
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
          detail: JSON.stringify({
            matches: [{ id: "obsidian.create" }, { id: "obsidian.read" }],
          }),
        },
      },
      {
        type: "stage",
        stage: {
          state: "succeeded",
          label: "Operate",
          durationMs: 1200,
          attribution: {
            executionId: execId,
            workflowId: "commander",
            definitionVersion: 2,
            definitionHash: "7c6b5a4938271605",
            stepRunId,
            stepId: "operate",
            agentId: "commander",
            invocationId: invId,
            modelProfileId: "commander",
          },
        },
      },
      {
        type: "trace_clock",
        turnId: "live-turn-1",
        resultReadyAt: 3200,
        reporting: false,
        stop: "completed",
        replyProducer: "responder",
        replyInvocationId: "reply-invocation",
      },
    ];
    for (const ev of completionEvents) {
      state = projectChatEvent(state, ev);
    }
    const finalStory = projectExecutionStory(state.trace!);
    expect(state.trace?.nodes.find((node) => node.kind === "reply")?.correlation).toMatchObject({
      agentId: "responder",
      invocationId: "reply-invocation",
    });
    expect(finalStory.readiness).toBe("ready");
    expect(finalStory.rail.map((c) => `${c.label} ${c.statusGlyph}`)).toEqual(["Decision ✓", "Operate ✓", "Reply ✓"]);
    const settledCall = finalStory.rows.find((r) => r.label === "Catalog search");
    expect(settledCall?.statusGlyph).toBe("✓");
    expect(settledCall?.message).toBe("Found obsidian.create and 1 more");
    expect(settledCall?.durationText).toBe("0.3s");
    expect(settledCall?.provenance.definitionHash).toBe("7c6b5a4938271605");
  });
});

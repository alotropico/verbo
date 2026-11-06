import { describe, expect, it } from "vitest";
import { projectExecutionStory } from "./execution-story";
import { EXECUTION_TRACE_VERSION, evaluateTrace, executionTraceSchema, type ExecutionTrace, type TraceNode } from "./execution-trace";
import type { ExchangeTrace, ModelExchange } from "./model-exchange";

// Stage H regressions: the story may only state what the trace recorded.

function node(partial: Partial<TraceNode> & Pick<TraceNode, "id" | "kind" | "label" | "order">): TraceNode {
  return {
    lifecycle: "finished",
    outcome: "succeeded",
    severity: "success",
    disposition: "executed",
    effect: "none",
    ...partial,
  };
}

function trace(nodes: TraceNode[]): ExecutionTrace {
  return {
    version: EXECUTION_TRACE_VERSION,
    turnId: "turn-h",
    revision: 1,
    readiness: "ready",
    nodes,
    incidents: [],
    summary: { state: "finished", durationAvailable: false },
    timing: {},
  };
}

const decision = node({ id: "route", kind: "routing", label: "Decision", order: 0, correlation: { workflowId: "commander" } });
const reply = node({ id: "reply", kind: "reply", label: "Reply", order: 9 });

describe("execution story honesty", () => {
  it("prefers the captured request model and labels configuration-only fallbacks", () => {
    const invocationId = "model-choice";
    const stage = node({
      id: "model-stage",
      kind: "step",
      label: "Direct reply",
      order: 1,
      correlation: { stepId: "direct-reply", invocationId, agentId: "conversational" },
    });
    const exchange: ModelExchange = {
      id: "exchange",
      startedAt: 1,
      status: "completed",
      capture: "full",
      configuredSettings: { model: "configured" },
      request: { model: "actually-sent" },
      response: [],
      invocation: { id: invocationId, agentId: "conversational", allowed: {}, discoverable: {}, forbidden: [] },
    };
    const inspect = (
      request: ModelExchange["request"],
    ): ReturnType<typeof projectExecutionStory>["rows"][number]["inspector"] | undefined =>
      projectExecutionStory(trace([decision, stage, reply]), {
        inspection: { threadId: "t", messageId: "m", requests: [{ ...exchange, request }], events: [] },
      }).rows.find((row) => row.nodeId === stage.id)?.inspector;
    expect(inspect(exchange.request)).toMatchObject({ modelName: "actually-sent" });
    expect(inspect(null)).toMatchObject({ modelName: "configured (configured)" });
  });
  it("keeps a saved restart notice incomplete while preserving pending approval as waiting", () => {
    const recovered = evaluateTrace({
      turnId: "restarted",
      calls: [],
      clock: { assumeReady: true, stop: "paused", interrupted: true, replyProducer: "controller" },
    });
    const saved = executionTraceSchema.parse(JSON.parse(JSON.stringify(recovered)));
    const story = projectExecutionStory(saved);
    expect(story.verdict).toMatchObject({ verdict: "Incomplete", reason: "interrupted by restart" });
    expect(story.rail.find((chip) => chip.label === "Reply")?.status).toBe("warning");
    expect(story.rows.find((row) => row.label === "Reply")).toMatchObject({
      actor: { kind: "controller" },
      message: "Interrupted work needs review",
    });
    expect(story.defaultExpanded).toBe(true);
    const waiting = evaluateTrace({
      turnId: "restarted",
      calls: [
        {
          id: "approval",
          toolName: "actions.invoke",
          order: 0,
          result: { action: "files.edit", status: "requires_confirmation", summary: "Review edit.", operationId: "operation" },
        },
      ],
      clock: { assumeReady: true, stop: "paused", interrupted: true, replyProducer: "controller" },
    });
    expect(projectExecutionStory(waiting).verdict.verdict).toBe("Waiting");
    expect(
      projectExecutionStory(
        evaluateTrace({ turnId: "done", calls: [], clock: { assumeReady: true, stop: "completed", replyProducer: "controller" } }),
      ).verdict.verdict,
    ).toBe("Answered");
  });
  it("uses an owner admission matched by tool-call ID and never guesses argument resolution", () => {
    const snapshot = trace([
      decision,
      node({
        id: "call-one",
        kind: "call",
        label: "files.search",
        order: 1,
        argsJson: JSON.stringify({ name: "search", args: { root: "my vault" } }),
        correlation: { toolCallId: "call-one" },
      }),
      reply,
    ]);
    const event: ExchangeTrace = {
      id: "resolution",
      order: 1,
      createdAt: 1,
      kind: "command_resolution",
      capture: "full",
      payload: {
        toolCallId: "call-one",
        submitted: { name: "search", args: { root: "my vault" } },
        resolved: { name: "files.search", args: { root: "nous:/", pageSize: 20 } },
      },
    };
    const options = { inspection: { threadId: "t", messageId: "m", requests: [], events: [], trace: [event] } };
    expect(projectExecutionStory(snapshot, options).rows.find((row) => row.nodeId === "call-one")?.inspector).toMatchObject({
      submittedArgs: { args: { root: "my vault" } },
      resolvedArgs: { root: "nous:/", pageSize: 20 },
      argumentSource: "owner-admission",
    });
    expect(projectExecutionStory(snapshot).rows.find((row) => row.nodeId === "call-one")?.inspector).not.toHaveProperty("resolvedArgs");
  });
  it("shows agent boundaries only when their correlated events were recorded", () => {
    const operation = node({
      id: "op",
      kind: "step",
      label: "Operate",
      order: 1,
      correlation: { stepId: "operate", invocationId: "invocation-one", agentId: "commander" },
    });
    const snapshot = trace([decision, operation, reply]);
    const events: ExchangeTrace[] = ["agent_dispatch", "agent_return"].map((kind, index) => ({
      id: `boundary-${index}`,
      order: index,
      createdAt: index,
      kind: kind as ExchangeTrace["kind"],
      capture: "full",
      payload: {},
      agent: { agentId: "commander", invocationId: "invocation-one" },
    }));
    const inspection = { threadId: "thread", messageId: "message", requests: [], events: [], trace: events };
    const all = projectExecutionStory(snapshot, { mode: "all-events", inspection });
    expect(all.rows.filter((row) => row.label === "Agent dispatch" || row.label === "Agent return")).toHaveLength(2);
    expect(projectExecutionStory(snapshot, { mode: "all-events" }).rows.some((row) => row.label === "Agent dispatch")).toBe(false);
    expect(projectExecutionStory(snapshot, { inspection }).rows.some((row) => row.label === "Agent dispatch")).toBe(false);
  });
  it.each(["routing", "reply"] as const)("includes recorded %s boundaries with exact invocation links", (kind) => {
    const stage = node({
      id: kind,
      kind,
      label: kind,
      order: 1,
      correlation: { workflowId: "commander", invocationId: "exact-invocation", agentId: kind === "routing" ? "decision" : "responder" },
    });
    const events: ExchangeTrace[] = ["agent_dispatch", "agent_return"].map((eventKind, index) => ({
      id: `event-${index}`,
      order: index,
      createdAt: index,
      kind: eventKind as ExchangeTrace["kind"],
      capture: "full",
      payload: index ? { stop: "failed" } : {},
      agent: {
        agentId: kind === "routing" ? "decision" : "writer",
        modelProfileId: kind === "routing" ? "decision" : "responder",
        invocationId: "exact-invocation",
      },
    }));
    const snapshot = trace([stage]);
    const inspection = { threadId: "t", messageId: "m", requests: [], events: [], trace: events };
    const all = projectExecutionStory(snapshot, { mode: "all-events", inspection });
    expect(all.rows.map((row) => row.label)).toEqual(["Agent dispatch", kind === "routing" ? "Decision" : "Reply", "Agent return"]);
    const [dispatch, , returned] = all.rows;
    expect(dispatch?.causalLinks.consumedByRowId).toBe(`row:${kind}`);
    expect(returned?.causalLinks.requestedByRowId).toBe(`row:${kind}`);
    expect(returned?.status).toBe("failed");
    expect(returned?.provenance).toMatchObject({
      invocationId: "exact-invocation",
      modelProfileId: kind === "routing" ? "decision" : "responder",
    });
    expect(returned?.provenance).not.toHaveProperty("stepRunId");
    const foreign = {
      ...inspection,
      trace: events.map((event) => ({ ...event, agent: { ...event.agent!, invocationId: "other-invocation" } })),
    };
    expect(projectExecutionStory(snapshot, { mode: "all-events", inspection: foreign }).rows).toHaveLength(1);
    expect(projectExecutionStory(snapshot, { inspection }).rows).toHaveLength(1);
  });
  it("shows one boundary pair when a conversational step also supplies the final reply", () => {
    const correlation = { invocationId: "same-invocation", agentId: "conversational", workflowId: "conversational" };
    const snapshot = trace([
      node({ id: "direct", kind: "step", label: "Direct", order: 1, correlation: { ...correlation, stepId: "direct" } }),
      node({ id: "reply", kind: "reply", label: "Reply", order: 2, correlation }),
    ]);
    const events: ExchangeTrace[] = ["agent_dispatch", "agent_return"].map((kind, index) => ({
      id: `event-${index}`,
      order: index,
      createdAt: index,
      kind: kind as ExchangeTrace["kind"],
      capture: "full",
      payload: {},
      agent: { agentId: "conversational", invocationId: "same-invocation" },
    }));
    const all = projectExecutionStory(snapshot, {
      mode: "all-events",
      inspection: { threadId: "t", messageId: "m", requests: [], events: [], trace: events },
    });
    expect(all.rows.filter((row) => row.label === "Agent dispatch" || row.label === "Agent return")).toHaveLength(2);
    expect(all.rows.filter((row) => row.label === "Reply")).toHaveLength(1);
  });

  it("retains original and owner-resolved scope provenance through serialization", () => {
    const projected = evaluateTrace({
      turnId: "turn",
      calls: [
        {
          id: "search-one",
          toolName: "capabilities.search",
          order: 0,
          args: { query: "restaurant", target: "note", scope: "my vault" },
          result: {
            action: "files.search",
            status: "success",
            summary: "Found a note.",
            data: {
              search: {
                searched: [{ scope: "nous:/", resolutionOrigin: "unique-kind", resolvedArgs: { root: "nous:/", profile: "documents" } }],
              },
            },
          },
        },
      ],
    });
    const persisted = executionTraceSchema.parse(JSON.parse(JSON.stringify(projected)));
    const inspector = projectExecutionStory(persisted).rows.find((row) => row.nodeId === "search-one")?.inspector;
    expect(inspector).toMatchObject({
      submittedArgs: { scope: "my vault" },
      resolvedScope: "nous:/",
      resolutionOrigin: "unique-kind",
      resolvedArgs: { root: "nous:/", profile: "documents" },
    });
  });
  it("links a guard to the recorded earlier call, not a nearer call with the same name", () => {
    const operation = node({ id: "op", kind: "step", label: "Operate", order: 1, correlation: { stepId: "operate" } });
    const first = node({
      id: "first",
      parentId: "op",
      kind: "call",
      label: "files.read",
      toolName: "actions.invoke",
      actionId: "files.read",
      order: 2,
    });
    const other = { ...first, id: "different-args", order: 3 };
    const blocked = {
      ...first,
      id: "blocked",
      order: 4,
      disposition: "blocked" as const,
      correlation: { priorToolCallId: "first", stateRevision: 0 },
      reasonCode: "guard_blocked",
    };
    const story = projectExecutionStory(trace([decision, operation, first, other, blocked, reply]));
    expect(story.rows.find((row) => row.nodeId === "blocked")?.causalLinks.priorAttemptRowId).toBe("row:first");
    expect(story.rows.find((row) => row.nodeId === "different-args")?.causalLinks.priorAttemptRowId).toBeUndefined();
  });
  it.each(["files.search", "web.search"])("labels unified retrieval as %s rather than catalog discovery", (actionId) => {
    const operation = node({ id: "op", kind: "step", label: "Operate", order: 1, correlation: { stepId: "operate" } });
    const call = node({
      id: "unified",
      parentId: "op",
      kind: "call",
      label: actionId,
      order: 2,
      toolName: "capabilities.search",
      actionId,
      activity: "search",
      summary: "Found a result.",
    });
    const story = projectExecutionStory(trace([decision, operation, call, reply]));
    const row = story.rows.find((entry) => entry.nodeId === "unified");
    expect(row?.label).toBe(actionId === "files.search" ? "File search" : "Web search");
    expect(row?.actor.name).not.toBe("Catalog search");
  });

  it("a stage that failed after successful calls is Failed at its own terminal row, and stays expanded", () => {
    const stepNode = node({
      id: "op",
      kind: "step",
      label: "Operate",
      order: 1,
      outcome: "failed",
      severity: "error",
      reasonCode: "context_capacity",
      summary: "The required instructions, user message, and tool results do not fit the context budget.",
      correlation: { stepId: "operate", workflowId: "commander" },
    });
    const call = node({
      id: "call-1",
      parentId: "op",
      kind: "call",
      label: "files.read",
      order: 2,
      toolName: "actions.invoke",
      actionId: "files.read",
      activity: "read",
      correlation: { stepRunId: "op" },
    });
    const story = projectExecutionStory(trace([decision, stepNode, call, reply]));
    expect(story.rail.find((c) => c.label === "Operate")?.status).toBe("failed");
    const terminal = story.rows.find((r) => r.id === "row:op:terminal");
    expect(terminal?.status).toBe("failed");
    expect(terminal?.message).toMatch(/context budget/u);
    expect(story.verdict.verdict).toBe("Failed");
    expect(story.verdict.causalRowId).toBe("row:op:terminal");
    expect(story.defaultExpanded).toBe(true);
    // The call was issued by the Operate invocation, not by whatever row preceded it.
    expect(story.rows.find((r) => r.nodeId === "call-1")?.causalLinks.requestedByRowId).toBe("row:op");
  });

  it("a single-invocation stage that failed is one row with the recorded reason, not success copy", () => {
    const writeBody = node({
      id: "wb",
      kind: "step",
      label: "Write body",
      order: 1,
      outcome: "failed",
      severity: "error",
      summary: "The writer invocation returned an invalid result.",
      correlation: { stepId: "write-body", workflowId: "obsidian" },
    });
    const story = projectExecutionStory(trace([{ ...decision, correlation: { workflowId: "obsidian" } }, writeBody, reply]));
    const row = story.rows.find((r) => r.id === "row:wb");
    expect(row?.status).toBe("failed");
    expect(row?.message).toBe("The writer invocation returned an invalid result.");
    expect(story.rows.some((r) => /Note body prepared/u.test(r.message))).toBe(false);
  });

  it("a user stop during Decision is not a selected workflow", () => {
    const stopped = { ...decision, outcome: "cancelled" as const, severity: "muted" as const, summary: "You stopped this reply." };
    const story = projectExecutionStory(trace([stopped]));
    expect(story.rows[0]?.status).toBe("stopped");
    expect(story.rows[0]?.message).not.toMatch(/workflow selected/u);
  });

  it("the Operation row names the operation that actually ran next", () => {
    const operation = node({ id: "opn", kind: "step", label: "Operation", order: 1, correlation: { stepId: "operation" } });
    const rename = node({ id: "ren", kind: "step", label: "Rename note", order: 2, correlation: { stepId: "rename" } });
    const story = projectExecutionStory(trace([decision, operation, rename, reply]));
    expect(story.rows.find((r) => r.id === "row:opn")?.message).toBe("Rename note selected");
  });

  it("an assessment does not claim a direct answer before the branch is recorded", () => {
    const assess = node({ id: "as", kind: "step", label: "assess", order: 1, correlation: { stepId: "assess" } });
    const route = node({ id: "rt", kind: "step", label: "route", order: 2, correlation: { stepId: "route" } });
    const story = projectExecutionStory({ ...trace([decision, assess, route]), readiness: "working" });
    expect(story.rows.find((r) => r.id === "row:as")?.message).not.toBe("Direct answer selected");
  });

  it("a file-search page never reads as an exact total", () => {
    const step = node({ id: "lk", kind: "step", label: "Local lookup", order: 1, correlation: { stepId: "local-lookup" } });
    const subjects = Array.from({ length: 20 }, (_, i) => ({ role: "source" as const, path: `nous:/places/f${i}.md` }));
    const search = node({
      id: "fs",
      parentId: "lk",
      kind: "call",
      label: "files.search",
      order: 2,
      toolName: "actions.invoke",
      actionId: "files.search",
      activity: "search",
      subjects,
      collection: { returned: 20, hasMore: true },
    });
    const partial = projectExecutionStory(trace([decision, step, search, reply]));
    expect(partial.rows.find((r) => r.nodeId === "fs")?.message).toBe("Found f0.md and more available; 20 on this page");
    const known = projectExecutionStory(
      trace([decision, step, { ...search, collection: { returned: 20, hasMore: true, total: 57 } }, reply]),
    );
    expect(known.rows.find((r) => r.nodeId === "fs")?.message).toBe("Found f0.md and 56 more");
  });

  it("a provider that failed before a usable one stays a local ⚠ on its web search row", () => {
    const step = node({ id: "wl", kind: "step", label: "Web lookup", order: 1, correlation: { stepId: "web-lookup" } });
    const search = node({
      id: "ws",
      parentId: "wl",
      kind: "call",
      label: "web.search",
      order: 2,
      toolName: "actions.invoke",
      actionId: "web.search",
      activity: "search",
      detailJson: JSON.stringify({ results: [{ title: "Obsidian CLI - Obsidian Help", url: "https://help.obsidian.md/cli" }] }),
      providerIssues: [{ engine: "duckduckgo", outcome: "captcha_or_block" }],
    });
    const story = projectExecutionStory(trace([decision, step, search, reply]));
    const row = story.rows.find((r) => r.nodeId === "ws");
    expect(row?.status).toBe("warning");
    expect(row?.message).toBe("Found Obsidian CLI - Obsidian Help; DuckDuckGo unavailable (CAPTCHA)");
    expect(story.rail.find((c) => c.label === "Web lookup")?.status).toBe("succeeded");
  });

  it("the Response tab never shows controller text as model output", () => {
    const stepNode = node({
      id: "dr",
      kind: "step",
      label: "Direct reply",
      order: 1,
      summary: "Controller note",
      correlation: { stepId: "direct-reply" },
    });
    const story = projectExecutionStory(trace([decision, stepNode, reply]));
    const inspector = story.rows.find((r) => r.id === "row:dr")?.inspector;
    expect(inspector?.kind === "model" && inspector.responseText).toBe("Not captured");
  });

  it("a rejected Responder reply is a controller substitution with its reason, and the Reply is not ✓", () => {
    const obsidianDecision = { ...decision, correlation: { workflowId: "obsidian" } };
    const save = node({ id: "sv", kind: "step", label: "Save new", order: 1, correlation: { stepId: "save-new" } });
    const story = projectExecutionStory(trace([obsidianDecision, save, { ...reply, correlation: { agentId: "controller" } }]), {
      inspection: {
        threadId: "t",
        messageId: "m",
        requests: [],
        events: [],
        trace: [
          {
            id: "x",
            order: 1,
            createdAt: 1,
            kind: "controller_decision",
            capture: "full",
            payload: {
              type: "substitution",
              check: "presentation",
              code: "omitted_listed_path",
              reason: "Presentation omitted a listed path",
            },
          },
        ],
      },
    });
    const check = story.rows.find((r) => r.label === "Reply check");
    expect(check?.status).toBe("rejected");
    expect(check?.message).toMatch(/omitted a listed path/u);
    expect(story.rail.find((c) => c.label === "Reply")?.status).toBe("warning");
  });

  it("a stage stopped by the user reads Stopped, not Failed", () => {
    const stepNode = node({
      id: "op",
      kind: "step",
      label: "Operate",
      order: 1,
      outcome: "cancelled",
      severity: "muted",
      summary: "You stopped this reply.",
      correlation: { stepId: "operate" },
    });
    const call = node({
      id: "c",
      parentId: "op",
      kind: "call",
      label: "files.read",
      order: 2,
      toolName: "actions.invoke",
      actionId: "files.read",
    });
    const story = projectExecutionStory(trace([decision, stepNode, call]));
    expect(story.verdict.verdict).toBe("Stopped");
    expect(story.rows.find((r) => r.id === "row:op:terminal")?.status).toBe("stopped");
  });
});

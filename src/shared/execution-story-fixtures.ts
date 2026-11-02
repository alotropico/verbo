import { evaluateRecordedParts, evaluateTrace } from "./execution-trace";
import type { ExecutionTrace, RecordedPart } from "./execution-trace";
import { projectExecutionStory } from "./execution-story";
import type { ExecutionStoryProjection } from "./execution-story";
import type { ExchangeInspection } from "./model-exchange";

export type ExecutionStoryFixture = {
  id: string;
  title: string;
  source: "recorded_export" | "recorded_screenshot" | "synthetic_state";
  description: string;
  trace: ExecutionTrace;
  inspection?: ExchangeInspection;
  story: ExecutionStoryProjection;
  allEventsStory: ExecutionStoryProjection;
};

const EXEC_ID_1 = "10000000-0000-4000-8000-000000000001";
const EXEC_ID_2 = "10000000-0000-4000-8000-000000000002";
const EXEC_ID_3 = "10000000-0000-4000-8000-000000000003";
const EXEC_ID_4 = "10000000-0000-4000-8000-000000000004";
const EXEC_ID_5 = "10000000-0000-4000-8000-000000000005";
const EXEC_ID_6 = "10000000-0000-4000-8000-000000000006";
const EXEC_ID_7 = "10000000-0000-4000-8000-000000000007";
const EXEC_ID_8 = "10000000-0000-4000-8000-000000000008";

const INV_ROUTE_1 = "20000000-0000-4000-8000-000000000001";
const INV_STEP_1 = "20000000-0000-4000-8000-000000000002";
const INV_STEP_2 = "20000000-0000-4000-8000-000000000003";
const INV_STEP_3 = "20000000-0000-4000-8000-000000000004";
const INV_STEP_4 = "20000000-0000-4000-8000-000000000005";

const STEP_RUN_1 = "30000000-0000-4000-8000-000000000001";
const STEP_RUN_2 = "30000000-0000-4000-8000-000000000002";
const STEP_RUN_3 = "30000000-0000-4000-8000-000000000003";
const STEP_RUN_4 = "30000000-0000-4000-8000-000000000004";

function buildFixture(input: {
  id: string;
  title: string;
  source: ExecutionStoryFixture["source"];
  description: string;
  trace: ExecutionTrace;
  inspection?: ExchangeInspection;
  now?: number;
}): ExecutionStoryFixture {
  return {
    id: input.id,
    title: input.title,
    source: input.source,
    description: input.description,
    trace: input.trace,
    ...(input.inspection ? { inspection: input.inspection } : {}),
    story: projectExecutionStory(input.trace, {
      mode: "story",
      ...(input.inspection ? { inspection: input.inspection } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    }),
    allEventsStory: projectExecutionStory(input.trace, {
      mode: "all-events",
      ...(input.inspection ? { inspection: input.inspection } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    }),
  };
}

/**
 * 1a. Metaphor vs Metonymy — Direct reply time limit (Export 1, Turn 3)
 */
export const FIXTURE_METAPHOR_TIMEOUT: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "conversational",
        state: "succeeded",
        modelProfileId: "decision",
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_1,
        workflowId: "conversational",
        definitionVersion: 1,
        definitionHash: "a1b2c3d4e5f60718",
        status: "failed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Assess",
        attribution: {
          executionId: EXEC_ID_1,
          workflowId: "conversational",
          definitionVersion: 1,
          definitionHash: "a1b2c3d4e5f60718",
          stepRunId: STEP_RUN_1,
          stepId: "assess",
          agentId: "decision",
          invocationId: INV_STEP_1,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Route",
        attribution: {
          executionId: EXEC_ID_1,
          workflowId: "conversational",
          definitionVersion: 1,
          definitionHash: "a1b2c3d4e5f60718",
          stepRunId: STEP_RUN_2,
          stepId: "route",
          agentId: "decision",
          invocationId: INV_STEP_2,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "failed",
        label: "Direct reply",
        reasonCode: "model_timeout",
        summary: "The conversational invocation reached its time limit.",
        attribution: {
          executionId: EXEC_ID_1,
          workflowId: "conversational",
          definitionVersion: 1,
          definitionHash: "a1b2c3d4e5f60718",
          stepRunId: STEP_RUN_3,
          stepId: "direct-reply",
          agentId: "conversational",
          invocationId: INV_STEP_3,
          modelProfileId: "conversational",
        },
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-metaphor-timeout",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 159_238,
      stop: "failed",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "metaphor-timeout",
    title: "Metaphor vs Metonymy — Direct reply time limit",
    source: "recorded_export",
    description:
      "Conversational direct reply hits its invocation time limit after 159s; Direct reply is ◷ timed_out and verdict is Failed · time limit.",
    trace,
  });
})();

/**
 * 1b. Metaphor vs Metonymy — Decision failure on context budget (Export 1, Turn 5)
 */
export const FIXTURE_METAPHOR_CONTEXT_BUDGET: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        state: "failed",
        modelProfileId: "decision",
        reasonCode: "context_capacity",
        summary: "The required instructions, user message, and tool results do not fit the context budget.",
        durationMs: 1621,
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-metaphor-context-budget",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 1621,
      stop: "capacity",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "metaphor-context-budget",
    title: "Metaphor vs Metonymy — Decision context budget failure",
    source: "recorded_export",
    description: "Decision stage fails after 1.6s when mandatory instructions and user message exceed the context budget.",
    trace,
  });
})();

/**
 * 2. Restaurant count — Commander time limit + user stop (Export 2)
 */
export const FIXTURE_RESTAURANT_COUNT: ExecutionStoryFixture = (() => {
  const restaurantFiles = [
    "nous:/bahia-sead-food.md",
    "nous:/salvador-restaurants.md",
    "nous:/rio-vermelho-dining.md",
    "nous:/barra-cafes.md",
    "nous:/pelourinho-food.md",
    "nous:/itapua-seafood.md",
    "nous:/pituba-bistros.md",
    "nous:/santo-antonio-bars.md",
    "nous:/horto-florestal.md",
    "nous:/aminho-das-arvores.md",
    "nous:/graca-bakery.md",
    "nous:/ondina-beach-food.md",
    "nous:/stella-maris-dining.md",
    "nous:/brotas-traditional.md",
    "nous:/federacao-lunch.md",
    "nous:/cabula-spots.md",
    "nous:/bonfim-classics.md",
  ];
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "conversational",
        state: "succeeded",
        modelProfileId: "decision",
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_2,
        workflowId: "conversational",
        definitionVersion: 1,
        definitionHash: "a1b2c3d4e5f60718",
        status: "failed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Assess",
        attribution: {
          executionId: EXEC_ID_2,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_1,
          stepId: "assess",
          agentId: "decision",
          invocationId: INV_STEP_1,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Route",
        attribution: {
          executionId: EXEC_ID_2,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_2,
          stepId: "route",
          agentId: "decision",
          invocationId: INV_STEP_2,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "failed",
        label: "Local lookup",
        reasonCode: "model_timeout",
        summary: "The commander invocation reached its time limit.",
        attribution: {
          executionId: EXEC_ID_2,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_3,
          stepId: "local-lookup",
          agentId: "commander",
          invocationId: INV_STEP_3,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-cat-1",
      toolName: "capabilities.search",
      args: { query: "obsidian search notes" },
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "2 command matches.",
        detail: JSON.stringify({
          matches: [{ id: "files.search" }, { id: "files.read" }],
        }),
      },
      attribution: {
        executionId: EXEC_ID_2,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
        agentId: "commander",
        invocationId: INV_STEP_3,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-scopes-1",
      toolName: "actions.invoke",
      args: { id: "files.scopes", args: {} },
      result: {
        action: "files.scopes",
        status: "success",
        summary: "scopes 1 item",
        activity: "read",
        subjects: [{ path: "nous:/", role: "source" }],
      },
      attribution: {
        executionId: EXEC_ID_2,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
        agentId: "commander",
        invocationId: INV_STEP_3,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-fsearch-1",
      toolName: "actions.invoke",
      args: { id: "files.search", args: { scope: "Nous", query: "restaurant" } },
      result: {
        action: "files.search",
        status: "success",
        summary: "search 17 items",
        activity: "search",
        subjects: restaurantFiles.map((path) => ({
          path,
          role: "source" as const,
        })),
      },
      attribution: {
        executionId: EXEC_ID_2,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
        agentId: "commander",
        invocationId: INV_STEP_3,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-fread-1",
      toolName: "actions.invoke",
      args: { id: "files.read", args: { path: "nous:/bahia-sead-food.md" } },
      result: {
        action: "files.read",
        status: "success",
        summary: "read 1 item",
        activity: "read",
        subjects: [{ path: "nous:/bahia-sead-food.md", role: "source" }],
      },
      attribution: {
        executionId: EXEC_ID_2,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
        agentId: "commander",
        invocationId: INV_STEP_3,
        modelProfileId: "commander",
      },
    },
    {
      type: "data",
      name: "backend-notice",
      data: {
        id: "notice-stop",
        severity: "info",
        code: "turn_cancelled",
        message: "You stopped this reply.",
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-restaurant-count",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 288_134,
      stop: "cancelled",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "restaurant-count",
    title: "Restaurant count — Local lookup time limit + user stop",
    source: "recorded_export",
    description:
      "Local lookup finds 17 matching files ('Found [bahia-sead-food.md] and 16 more'), hits Commander time limit, and records user stop; Local lookup is ◷ (never overwritten to ✓ by successful child searches).",
    trace,
  });
})();

/**
 * 3. Verbo Command Test — Obsidian note creation with earlier rejected and reused calls (Export 3 / Wireframe B)
 */
export const FIXTURE_VERBO_COMMAND_TEST: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "obsidian",
        state: "succeeded",
        modelProfileId: "decision",
        durationMs: 500,
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_3,
        workflowId: "obsidian",
        definitionVersion: 1,
        definitionHash: "9f8e7d6c5b4a3210",
        status: "completed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Operation",
        durationMs: 800,
        attribution: {
          executionId: EXEC_ID_3,
          workflowId: "obsidian",
          definitionVersion: 1,
          definitionHash: "9f8e7d6c5b4a3210",
          stepRunId: STEP_RUN_1,
          stepId: "operation",
          agentId: "decision",
          invocationId: INV_STEP_1,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Route",
        durationMs: 10,
        attribution: {
          executionId: EXEC_ID_3,
          workflowId: "obsidian",
          definitionVersion: 1,
          definitionHash: "9f8e7d6c5b4a3210",
          stepRunId: STEP_RUN_2,
          stepId: "route",
          agentId: "decision",
          invocationId: INV_STEP_2,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Write body",
        durationMs: 8300,
        attribution: {
          executionId: EXEC_ID_3,
          workflowId: "obsidian",
          definitionVersion: 1,
          definitionHash: "9f8e7d6c5b4a3210",
          stepRunId: STEP_RUN_3,
          stepId: "write-body",
          agentId: "writer",
          invocationId: INV_STEP_3,
          modelProfileId: "writer",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Save new",
        durationMs: 12_000,
        attribution: {
          executionId: EXEC_ID_3,
          workflowId: "obsidian",
          definitionVersion: 1,
          definitionHash: "9f8e7d6c5b4a3210",
          stepRunId: STEP_RUN_4,
          stepId: "save-new",
          agentId: "commander",
          invocationId: INV_STEP_4,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-obs-cat",
      toolName: "capabilities.search",
      args: { query: "obsidian create" },
      durationMs: 300,
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "2 command matches.",
        detail: JSON.stringify({
          matches: [{ id: "obsidian.create" }, { id: "obsidian.append" }],
        }),
      },
      attribution: {
        executionId: EXEC_ID_3,
        workflowId: "obsidian",
        definitionVersion: 1,
        definitionHash: "9f8e7d6c5b4a3210",
        stepRunId: STEP_RUN_4,
        stepId: "save-new",
        agentId: "commander",
        invocationId: INV_STEP_4,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-obs-create-1",
      toolName: "actions.invoke",
      args: {
        id: "obsidian.create",
        args: {
          path: "verbo-command-test.md",
          content: "Testing note creation.",
          contentRef: "draftBody",
        },
      },
      durationMs: 100,
      result: {
        action: "obsidian.create",
        status: "error",
        code: "invalid_args",
        summary: "Supply content or contentRef.",
        activity: "change",
      },
      attribution: {
        executionId: EXEC_ID_3,
        workflowId: "obsidian",
        definitionVersion: 1,
        definitionHash: "9f8e7d6c5b4a3210",
        stepRunId: STEP_RUN_4,
        stepId: "save-new",
        agentId: "commander",
        invocationId: INV_STEP_4,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-obs-create-2",
      guard: { priorToolCallId: "call-obs-create-1", stateRevision: 0 },
      toolName: "actions.invoke",
      args: {
        id: "obsidian.create",
        args: {
          path: "verbo-command-test.md",
          content: "Testing note creation.",
          contentRef: "draftBody",
        },
      },
      durationMs: 100,
      result: {
        action: "obsidian.create",
        status: "error",
        code: "duplicate_feedback",
        summary: "Supply content or contentRef.",
        activity: "change",
      },
      attribution: {
        executionId: EXEC_ID_3,
        workflowId: "obsidian",
        definitionVersion: 1,
        definitionHash: "9f8e7d6c5b4a3210",
        stepRunId: STEP_RUN_4,
        stepId: "save-new",
        agentId: "commander",
        invocationId: INV_STEP_4,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-obs-create-3",
      toolName: "actions.invoke",
      args: {
        id: "obsidian.create",
        args: {
          path: "verbo-command-test.md",
          contentRef: "draftBody",
        },
      },
      durationMs: 400,
      result: {
        action: "obsidian.create",
        status: "success",
        summary: "create 1 item",
        activity: "change",
        receiptId: "40000000-0000-4000-8000-000000000001",
        subjects: [{ path: "nous:/verbo-command-test.md", role: "destination" }],
      },
      attribution: {
        executionId: EXEC_ID_3,
        workflowId: "obsidian",
        definitionVersion: 1,
        definitionHash: "9f8e7d6c5b4a3210",
        stepRunId: STEP_RUN_4,
        stepId: "save-new",
        agentId: "commander",
        invocationId: INV_STEP_4,
        modelProfileId: "commander",
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-verbo-command-test",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 23_184,
      stop: "completed",
      replyProducer: "responder",
    },
  });
  const inspection: ExchangeInspection = {
    threadId: "conv-3",
    messageId: "msg-verbo-command-test",
    detailsStatus: "available",
    requests: [
      {
        id: "ex-write-body",
        status: "completed",
        capture: "full",
        startedAt: 1000,
        finishedAt: 9300,
        agent: {
          agentId: "writer",
          purpose: "writer",
          modelProfileId: "writer",
        },
        invocation: {
          id: INV_STEP_3,
          agentId: "writer",
          allowed: { modules: [], actions: [] },
          discoverable: { modules: [], actions: [] },
          forbidden: [],
        },
        configuredSettings: {
          model: "qwen3:8b",
          profileId: "writer",
          temperature: 0.2,
          think: false,
          numCtx: 8192,
          keepAlive: "5m",
        },
        effectiveSettings: {
          model: "qwen3:8b",
          profileId: "writer",
          temperature: 0.2,
          think: false,
          numCtx: 8192,
          keepAlive: "5m",
        },
        metrics: {
          promptTokens: 2800,
          generatedTokens: 350,
          estimatedPromptTokens: 2800,
          assignedContextWindow: 8192,
          promptBudgetTokens: 6144,
          contextUtilizationRatio: 2800 / 8192,
          utilizationBasis: "provider",
          wallTimeMs: 8300,
          queueWaitMs: 0,
          loadDurationNs: null,
          promptEvalDurationNs: null,
          evalDurationNs: null,
          totalDurationNs: null,
          doneReason: "stop",
        },
        contextManifest: {
          numCtx: 8192,
          budgetTokens: 6144,
          wireOverheadTokens: 16,
          mandatoryTokens: 2800,
          totalEstimatedTokens: 2800,
          fits: true,
          historyIncludedCount: 0,
          historyOmittedCount: 0,
          toolEventsCount: 0,
          sections: [
            {
              id: "system",
              label: "System & role instructions",
              bytes: 6000,
              tokens: 2400,
            },
            {
              id: "user",
              label: "User message",
              bytes: 960,
              tokens: 384,
            },
          ],
        },
        request: {
          model: "qwen3:8b",
          messages: [
            { role: "system", content: "You are the Writer agent..." },
            {
              role: "user",
              content: 'create a note called "verbo-command-test" with the content "Testing note creation."',
            },
          ],
          tools: [],
        },
        response: [
          {
            message: { content: '{"body":"Testing note creation."}' },
            done: true,
          },
        ],
      },
    ],
    events: [],
  };
  return buildFixture({
    id: "verbo-command-test",
    title: "Verbo Command Test — Note creation with rejected and reused attempts",
    source: "recorded_export",
    description:
      "Save new has an initial rejected obsidian.create (⊘), a duplicate reused attempt (↺), and a final succeeded creation (✓). Save new chip is ✓ and verdict is Done.",
    trace,
    inspection,
  });
})();

/**
 * 4. Verbo search impl — 11 catalog/list calls, unknown_tool (`files.scopes`), pre-limit stop (Export 4)
 */
export const FIXTURE_VERBO_SEARCH_IMPL: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "conversational",
        state: "succeeded",
        modelProfileId: "decision",
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_4,
        workflowId: "conversational",
        definitionVersion: 1,
        status: "failed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Assess",
        attribution: {
          executionId: EXEC_ID_4,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_1,
          stepId: "assess",
          agentId: "decision",
          invocationId: INV_STEP_1,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Route",
        attribution: {
          executionId: EXEC_ID_4,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_2,
          stepId: "route",
          agentId: "decision",
          invocationId: INV_STEP_2,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "failed",
        label: "Local lookup",
        reasonCode: "turn_limit",
        summary: "Execution stopped before its hard limit.",
        attribution: {
          executionId: EXEC_ID_4,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_3,
          stepId: "local-lookup",
          agentId: "commander",
          invocationId: INV_STEP_3,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-impl-1",
      toolName: "capabilities.search",
      args: { query: "verbo search" },
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "0 command matches.",
      },
      attribution: {
        executionId: EXEC_ID_4,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-impl-2",
      toolName: "capabilities.list",
      args: { category: "files" },
      result: {
        action: "capabilities.list",
        status: "success",
        summary: "4 commands in files.",
      },
      attribution: {
        executionId: EXEC_ID_4,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-impl-unknown",
      toolName: "files.scopes",
      args: {},
      result: {
        action: "files.scopes",
        status: "error",
        code: "unknown_tool",
        summary: "Only capabilities.list, capabilities.search, capabilities.describe, actions.invoke are available.",
      },
      attribution: {
        executionId: EXEC_ID_4,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "local-lookup",
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-verbo-search-impl",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 85_643,
      stop: "failed",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "verbo-search-impl",
    title: "Verbo search impl — unknown_tool and pre-limit close",
    source: "recorded_export",
    description: "Commander calls files.scopes directly as a tool (unknown_tool ⊘) and stops before the hard turn limit.",
    trace,
  });
})();

/**
 * 5. Verbo repo commits — Missing Git command discovery and tool-call decode failure (Export 5 / Wireframe C)
 */
export const FIXTURE_VERBO_REPO_COMMITS: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "commander",
        state: "succeeded",
        modelProfileId: "decision",
        durationMs: 400,
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_5,
        workflowId: "commander",
        definitionVersion: 2,
        definitionHash: "7c6b5a4938271605",
        status: "failed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "failed",
        label: "Operate",
        durationMs: 51_000,
        summary: "The model provider could not decode a tool call.",
        attribution: {
          executionId: EXEC_ID_5,
          workflowId: "commander",
          definitionVersion: 2,
          definitionHash: "7c6b5a4938271605",
          stepRunId: STEP_RUN_1,
          stepId: "operate",
          agentId: "commander",
          invocationId: INV_STEP_1,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-git-1",
      toolName: "capabilities.search",
      args: { query: "git log commits" },
      durationMs: 200,
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "0 command matches.",
      },
      attribution: {
        executionId: EXEC_ID_5,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
        agentId: "commander",
        invocationId: INV_STEP_1,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-git-2",
      toolName: "capabilities.list",
      args: { category: "projects" },
      durationMs: 100,
      result: {
        action: "capabilities.list",
        status: "success",
        summary: "2 commands in projects.",
      },
      attribution: {
        executionId: EXEC_ID_5,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
        agentId: "commander",
        invocationId: INV_STEP_1,
        modelProfileId: "commander",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-git-3",
      toolName: "capabilities.search",
      args: { query: "git log" },
      durationMs: 200,
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "0 command matches.",
      },
      attribution: {
        executionId: EXEC_ID_5,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
        agentId: "commander",
        invocationId: INV_STEP_1,
        modelProfileId: "commander",
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-verbo-repo-commits",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 52_642,
      stop: "failed",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "verbo-repo-commits",
    title: "Verbo repo commits — Missing Git command and decode failure",
    source: "recorded_export",
    description:
      "Catalog searches find no git command; provider fails to decode a tool call; Operate chip is ✕ and verdict is Failed · why.",
    trace,
  });
})();

/**
 * 6. Obsidian CLI Docs — Partial web searches + rejected synthesis draft (Export 6 / Wireframe E)
 */
export const FIXTURE_OBSIDIAN_CLI_DOCS: ExecutionStoryFixture = (() => {
  const firstResults = [
    {
      title: "Obsidian CLI - Obsidian Help",
      url: "https://help.obsidian.md/Extending+Obsidian/Obsidian+CLI",
    },
    {
      title: "Obsidian URI - Obsidian Help",
      url: "https://help.obsidian.md/Extending+Obsidian/Obsidian+URI",
    },
    {
      title: "Yakitrak/obsidian-cli on GitHub",
      url: "https://github.com/Yakitrak/obsidian-cli",
    },
    {
      title: "Obsidian Forum — Official CLI discussion",
      url: "https://forum.obsidian.md/t/official-cli/12345",
    },
    {
      title: "Obsidian Release Notes",
      url: "https://obsidian.md/changelog",
    },
  ];
  const secondResults = [
    firstResults[0],
    firstResults[1],
    firstResults[2],
    {
      title: "Obsidian Developer Docs",
      url: "https://docs.obsidian.md/Home",
    },
    {
      title: "Obsidian Command Palette Guide",
      url: "https://help.obsidian.md/Plugins/Command+palette",
    },
  ];
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "conversational",
        state: "succeeded",
        modelProfileId: "decision",
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_6,
        workflowId: "conversational",
        definitionVersion: 1,
        definitionHash: "a1b2c3d4e5f60718",
        status: "completed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Assess",
        attribution: {
          executionId: EXEC_ID_6,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_1,
          stepId: "assess",
          agentId: "decision",
          invocationId: INV_STEP_1,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Route",
        attribution: {
          executionId: EXEC_ID_6,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_2,
          stepId: "route",
          agentId: "decision",
          invocationId: INV_STEP_2,
          modelProfileId: "decision",
        },
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "succeeded",
        label: "Web lookup",
        attribution: {
          executionId: EXEC_ID_6,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_3,
          stepId: "web-lookup",
          agentId: "commander",
          invocationId: INV_STEP_3,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-web-cat",
      toolName: "capabilities.search",
      args: { query: "web search" },
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "1 command match.",
        detail: JSON.stringify({ matches: [{ id: "web.search" }] }),
      },
      attribution: {
        executionId: EXEC_ID_6,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "web-lookup",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-web-1",
      toolName: "actions.invoke",
      args: { id: "web.search", args: { query: "Obsidian CLI official documentation" } },
      result: {
        action: "web.search",
        status: "partial",
        summary: "brave returned 5 results; duckduckgo failed (SearxEngineCaptchaException)",
        activity: "search",
        detail: JSON.stringify({
          results: firstResults,
          failures: [{ provider: "duckduckgo", error: "SearxEngineCaptchaException" }],
        }),
      },
      attribution: {
        executionId: EXEC_ID_6,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "web-lookup",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-web-2",
      toolName: "actions.invoke",
      args: { id: "web.search", args: { query: "Obsidian CLI commands help.obsidian.md" } },
      result: {
        action: "web.search",
        status: "partial",
        summary: "brave returned 5 results; duckduckgo failed (SearxEngineCaptchaException)",
        activity: "search",
        detail: JSON.stringify({
          results: secondResults,
          failures: [{ provider: "duckduckgo", error: "SearxEngineCaptchaException" }],
        }),
      },
      attribution: {
        executionId: EXEC_ID_6,
        workflowId: "conversational",
        definitionVersion: 1,
        stepRunId: STEP_RUN_3,
        stepId: "web-lookup",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "partial",
        label: "Web synthesize",
        reasonCode: "citation_check_rejected",
        summary: "Draft rejected: unverified URL cited (https://help.obsidian.md/cli); verified source list used instead.",
        attribution: {
          executionId: EXEC_ID_6,
          workflowId: "conversational",
          definitionVersion: 1,
          stepRunId: STEP_RUN_4,
          stepId: "web-synthesize",
          agentId: "writer",
          invocationId: INV_STEP_4,
          modelProfileId: "writer",
        },
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-obsidian-cli-docs",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 162_870,
      stop: "completed",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "obsidian-cli-docs",
    title: "Obsidian CLI Docs — Partial web searches and rejected synthesis draft",
    source: "recorded_export",
    description:
      "Two web searches return Brave results while DuckDuckGo hits CAPTCHA (Web lookup is ✓, search rows are ⚠). Citation check rejects the synthesis draft (Web synthesize is ⚠) and delivers the verified source list (verdict: Incomplete · draft rejected).",
    trace,
  });
})();

/**
 * 7. Repeated-call screenshot — Guard blocks 3rd identical catalog search and stops Operate (Wireframe D)
 */
export const FIXTURE_REPEATED_CALL_GUARD: ExecutionStoryFixture = (() => {
  const parts: RecordedPart[] = [
    {
      type: "data",
      name: "routing-stage",
      data: {
        invocationId: INV_ROUTE_1,
        agentId: "decision",
        workflowId: "commander",
        state: "succeeded",
        modelProfileId: "decision",
      },
    },
    {
      type: "data",
      name: "workflow-execution",
      data: {
        id: EXEC_ID_7,
        workflowId: "commander",
        definitionVersion: 2,
        definitionHash: "7c6b5a4938271605",
        status: "failed",
      },
    },
    {
      type: "data",
      name: "workflow-stage",
      data: {
        state: "failed",
        label: "Operate",
        reasonCode: "no_progress",
        summary: "Repeated identical tool requests made no progress.",
        attribution: {
          executionId: EXEC_ID_7,
          workflowId: "commander",
          definitionVersion: 2,
          definitionHash: "7c6b5a4938271605",
          stepRunId: STEP_RUN_1,
          stepId: "operate",
          agentId: "commander",
          invocationId: INV_STEP_1,
          modelProfileId: "commander",
        },
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-rep-1",
      toolName: "capabilities.search",
      args: { query: "some.command" },
      result: {
        action: "capabilities.search",
        status: "success",
        summary: "3 command matches.",
        detail: JSON.stringify({
          matches: [{ id: "some.command" }, { id: "some.other" }, { id: "some.third" }],
        }),
      },
      attribution: {
        executionId: EXEC_ID_7,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-rep-2",
      toolName: "capabilities.search",
      args: { query: "some.command" },
      result: {
        action: "capabilities.search",
        status: "success",
        code: "duplicate_feedback",
        summary: "This exact capabilities.search discovery request already ran in this turn.",
      },
      attribution: {
        executionId: EXEC_ID_7,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
      },
    },
    {
      type: "tool-call",
      toolCallId: "call-rep-3",
      toolName: "capabilities.search",
      args: { query: "some.command" },
      result: {
        action: "capabilities.search",
        status: "denied",
        code: "guard_blocked",
        summary: "Blocked: same request repeated without new work.",
      },
      attribution: {
        executionId: EXEC_ID_7,
        workflowId: "commander",
        definitionVersion: 2,
        stepRunId: STEP_RUN_1,
        stepId: "operate",
      },
    },
  ];
  const trace = evaluateRecordedParts({
    turnId: "turn-repeated-call-guard",
    parts,
    clock: {
      workStartedAt: 0,
      resultReadyAt: 14_000,
      stop: "no_progress",
      replyProducer: "controller",
    },
  });
  return buildFixture({
    id: "repeated-call-guard",
    title: "Repeated request blocked without progress",
    source: "recorded_screenshot",
    description:
      "First catalog search executes (✓), second is reused (↺), third is guard-blocked (⊘), followed by controller Guard row (✕). Operate chip is ✕ and verdict is Failed · no progress.",
    trace,
  });
})();

/**
 * 8. Active running state — In-flight local file search (Wireframe A)
 */
export const FIXTURE_ACTIVE_LOCAL_LOOKUP: ExecutionStoryFixture = (() => {
  const trace = evaluateTrace({
    turnId: "turn-active-local",
    workflow: {
      executionId: EXEC_ID_8,
      workflowId: "conversational",
      definitionVersion: 1,
      definitionHash: "a1b2c3d4e5f60718",
      status: "running",
    },
    stages: [
      {
        id: INV_ROUTE_1,
        kind: "routing",
        label: "Decision",
        order: 0,
        state: "succeeded",
        workflowId: "conversational",
        durationMs: 500,
      },
      {
        id: STEP_RUN_1,
        kind: "step",
        label: "Assess",
        order: 1,
        state: "succeeded",
        parentId: EXEC_ID_8,
        executionId: EXEC_ID_8,
        workflowId: "conversational",
        stepId: "assess",
        agentId: "decider",
        durationMs: 800,
      },
      {
        id: STEP_RUN_2,
        kind: "step",
        label: "Route",
        order: 2,
        state: "succeeded",
        parentId: EXEC_ID_8,
        executionId: EXEC_ID_8,
        workflowId: "conversational",
        stepId: "route",
        agentId: "decider",
        durationMs: 10,
      },
      {
        id: STEP_RUN_3,
        kind: "step",
        label: "Local lookup",
        order: 3,
        state: "started",
        parentId: EXEC_ID_8,
        executionId: EXEC_ID_8,
        workflowId: "conversational",
        stepId: "local-lookup",
        agentId: "commander",
        durationMs: 18_000,
      },
    ],
    calls: [
      {
        id: "call-active-cat",
        parentId: STEP_RUN_3,
        toolName: "capabilities.search",
        order: 4,
        args: { query: "files search" },
        durationMs: 200,
        result: {
          action: "capabilities.search",
          status: "success",
          summary: "2 command matches.",
          detail: JSON.stringify({
            matches: [{ id: "files.search" }, { id: "files.scopes" }],
          }),
        },
      },
      {
        id: "call-active-scopes",
        parentId: STEP_RUN_3,
        toolName: "actions.invoke",
        order: 5,
        args: { id: "files.scopes", args: {} },
        durationMs: 100,
        result: {
          action: "files.scopes",
          status: "success",
          summary: "scopes 4 items",
          activity: "read",
          detail: JSON.stringify({
            scopes: [{ name: "Nous" }, { name: "Projects" }, { name: "Docs" }, { name: "Notes" }],
          }),
        },
      },
      {
        id: "call-active-fsearch",
        parentId: STEP_RUN_3,
        toolName: "actions.invoke",
        order: 6,
        args: {
          id: "files.search",
          args: { scope: "Nous", query: "restaurant" },
        },
        durationMs: 16_000,
      },
    ],
    clock: {
      workStartedAt: 0,
    },
  });
  return buildFixture({
    id: "active-local-lookup",
    title: "Active run — Local lookup in progress",
    source: "synthetic_state",
    description:
      "Live in-flight local lookup with ›local› branch connector, ◌ running status on Local lookup and File search, and defaultExpanded = true.",
    trace,
    now: 20_000,
  });
})();

export const EXECUTION_STORY_FIXTURES: readonly ExecutionStoryFixture[] = [
  FIXTURE_METAPHOR_TIMEOUT,
  FIXTURE_METAPHOR_CONTEXT_BUDGET,
  FIXTURE_RESTAURANT_COUNT,
  FIXTURE_VERBO_COMMAND_TEST,
  FIXTURE_VERBO_SEARCH_IMPL,
  FIXTURE_VERBO_REPO_COMMITS,
  FIXTURE_OBSIDIAN_CLI_DOCS,
  FIXTURE_REPEATED_CALL_GUARD,
  FIXTURE_ACTIVE_LOCAL_LOOKUP,
];

import { expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../../shared/config";
import { COMMANDER_INSTRUCTIONS } from "../../../shared/role-prompt-text/commander";
import { COMMANDER_TOOLS, commanderToolResult, createWebCitations, resolveCommanderCall } from "../../runtime/commander-tools";
import type { TurnUpdate } from "../../runtime/turn";
import { createRequestGate } from "../../runtime/request-gate";
import { captureOllama } from "../../test-support/ollama-capture";
import { createRegistry } from "../../test-support/registry";
import { commanderWorkflow, commanderWorkflowV1 } from "../../workflows/definitions/commander";
import { createTurnBudget, invokeAgent } from "../invoke";
import { prepareInvocation } from "./prepare-invocation";

it("omits volatile clock context only for a self-contained conceptual reply", () => {
  const req = {
    purpose: "conversational" as const, request: "How does evaporation work?",
    attribution: { workflowId: "conversational" as const, definitionVersion: 1, stepId: "direct-reply",
      executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb", stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349" },
  };
  expect(prepareInvocation({ ...req, concept: true }).concept).toBe(true);
  expect(prepareInvocation({ ...req, concept: true }).instructions).not.toContain("Location unknown.");
  expect(prepareInvocation({ ...req, concept: true, findings: ["Retrieved record"] }).concept).toBeUndefined();
  expect(prepareInvocation({ ...req, concept: true, attachments: "Document" }).concept).toBeUndefined();
  expect(prepareInvocation(req).instructions).toContain("Location unknown.");
});

it("keeps note revision and destination in the host while preserving the requested text", () => {
  const prepared = prepareInvocation({
    purpose: "writer", attribution: {
      workflowId: "obsidian", definitionVersion: 1, stepId: "edit-body",
      executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb", stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349",
    },
    value: { request: "Revise the opening", source: "First line.\n", path: "Draft.md",
      revision: "hash", sourceRef: "ref", target: "vaultId", notePolicy: { templateHash: "hash" } },
  });
  expect(prepared.task).toEqual({ request: "Revise the opening", source: "First line.\n", path: "Draft.md" });
});

it("sends the typed vault and three minimal tools on the first Commander request", async () => {
  const step = commanderWorkflow.steps[0]!;
  if (step.type !== "agent") throw new Error("Expected a Commander agent step");
  const request = "how many projects are there in the vault";
  const prepared = prepareInvocation({
    purpose: "commander",
    attribution: {
      executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb",
      stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349",
      workflowId: commanderWorkflow.id,
      definitionVersion: commanderWorkflow.version,
      stepId: step.id,
    },
    stepContext: step.context,
    capabilities: step.capabilities,
    value: { request, target: "internal-id" },
    selectedScope: { kind: "obsidian", alias: "garden" },
    commandCards: [],
    answers: {},
    receipts: [],
    contentRefs: [],
  });
  const stop = new Error("Captured the first request");
  const capture = vi.fn((_url: string, _init: RequestInit) => Promise.reject(stop));
  vi.stubGlobal("fetch", capture);
  try {
    await expect(invokeAgent({
      prepared,
      configured: {
        ...DEFAULT_CHAT_SETTINGS,
        roles: { commander: { agentId: "commander", label: "Commander", think: true, temperature: 0.1, numCtx: 16384 } },
      },
      context: { actor: "model", threadId: "test" },
      gate: createRequestGate(),
      registry: createRegistry([]),
      budget: createTurnBudget({ signal: new AbortController().signal, maxTools: 0 }),
    })).rejects.toBe(stop);
    expect(capture).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(capture.mock.calls[0]![1].body));
    expect(body.messages).toEqual([
      { role: "system", content: COMMANDER_INSTRUCTIONS },
      { role: "user", content: JSON.stringify({ request, target: { type: "obsidian", root: "garden:/" } }) },
    ]);
    expect(body.tools).toEqual(COMMANDER_TOOLS);
    expect(COMMANDER_TOOLS.map(({ function: fn }) => [fn.name, Object.keys(fn.parameters.properties)])).toEqual([
      ["search", ["query", "operation"]],
      ["commands", ["query"]],
      ["invoke", ["name", "args"]],
    ]);
    expect(prepared.selectedScope).toEqual({ kind: "obsidian", alias: "garden" });
    expect(body.think).toBe(false);
    expect(body.options).toMatchObject({ temperature: 0, num_ctx: 16384 });
    expect(body.format).toBeUndefined();
    expect(prepared.outputJsonSchema).toBeDefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("expands grouped citations across pages only from this invocation's verified search results", () => {
  const citations = createWebCitations();
  const a = { title: "A", url: "https://example.org/a", snippet: "First" };
  const b = { title: "B", url: "https://example.org/b", snippet: "Second" };
  const result = { action: "web.search", status: "success" as const, summary: "Results", data: { results: [a] } };
  expect(citations.project({ ...result, status: "error" })).toBeUndefined();
  expect(citations.project(result)?.sources).toEqual([{ ...a, id: "S1" }]);
  expect(citations.project({ ...result, action: "web.next", data: { results: [a, b] } })?.sources)
    .toEqual([{ ...a, id: "S1" }, { ...b, id: "S2" }]);
  expect(citations.expand("See [S2, S1].")).toBe("See [Source 2](https://example.org/b) [Source 1](https://example.org/a).");
  expect(citations.expand("[S1] [S3]")).toBeUndefined();
  expect(citations.expand("[S1](https://unverified.example)")).toBe("[S1](https://unverified.example)");
  expect(createWebCitations().expand("[S2]")).toBe("[S2]");
});

it("forwards the research flag only for an authorized public query", () => {
  const call = { id: "1", name: "search", arguments: { query: "biology", operation: "find", topic: "science" } };
  expect(resolveCommanderCall(call, undefined, true)?.arguments).toEqual({ query: "biology", operation: "find", target: "web", research: true });
  const ordinary = { ...call, arguments: { ...call.arguments, topic: "general" } };
  expect(resolveCommanderCall(ordinary, undefined, true)?.arguments).not.toHaveProperty("research");
  expect(resolveCommanderCall(call, undefined, false)).toBeUndefined();
  expect(resolveCommanderCall(call, { alias: "docs" }, true)?.arguments).not.toHaveProperty("research");
});

it("binds search to the selected vault even if the model supplies another scope", () => {
  const call = { id: "1", name: "search", arguments: { query: "projects", operation: "enumerate", scope: "tmp", target: "web" } };
  expect(resolveCommanderCall(call, { kind: "obsidian", alias: "nous" })).toEqual({
    id: "1",
    name: "capabilities.search",
    arguments: { query: "projects", operation: "enumerate", scope: "nous", target: "obsidian" },
  });
  expect(resolveCommanderCall(call)).toBeUndefined();
  expect(resolveCommanderCall(call, undefined, true)).toBeUndefined();
  expect(resolveCommanderCall({ ...call, arguments: { query: "private file", operation: "find", scope: "tmp" } }, undefined, true)).toBeUndefined();
  expect(resolveCommanderCall({ ...call, name: "capabilities.search" }, { alias: "nous" })).toBeUndefined();
  expect(resolveCommanderCall({ ...call, arguments: { query: "projects", operation: "discover" } }, { alias: "nous" })).toBeUndefined();
});

it("keeps named-project lookups inside the bound root", () => {
  const scope = { alias: "projects", projectCode: { root: "projects:/work/verbo" } };
  for (const path of ["/", "../other/src/file.ts", "projects:/work/other/file.ts", "C:/other/file.ts"]) {
    expect(resolveCommanderCall({ id: "1", name: "read", arguments: { path } }, scope)).toBeUndefined();
    expect(resolveCommanderCall({ id: "1", name: "search", arguments: { path, query: "implementation" } }, scope)).toBeUndefined();
  }
  expect(resolveCommanderCall({ id: "1", name: "invoke", arguments: { name: "web.search", args: { query: "private" } } }, scope)).toBeUndefined();
});

it("starts a free-form code search with one identifier and preserves literal symbols", () => {
  const root = "work:/example";
  const scope = { alias: "work", projectCode: { root } };
  const call = { id: "search-1", name: "search", arguments: { query: "synchronize data" } };
  expect(resolveCommanderCall(call, scope)?.arguments).toMatchObject({ args: { query: "synchronize", root } });
  expect(resolveCommanderCall(call, { ...scope, projectCode: { root, symbol: "data" } })?.arguments)
    .toMatchObject({ args: { query: "data", root } });
});

it("treats the selected project root as a whole-project search, never as a file glob", () => {
  const root = "projects:/work/verbo";
  const scope = { alias: "projects", projectCode: { root } };
  for (const path of [undefined, null, "", ".", "./", root, root + "/"]) {
    const call = { id: "1", name: "search", arguments: { query: "capabilities.search", path } };
    expect(resolveCommanderCall(call, scope)?.arguments).toEqual({
      name: "files.search", args: { root, query: "capabilities.search", mode: "content", profile: "code" },
    });
  }
});

it.each([commanderWorkflow, commanderWorkflowV1])(
  "replays the captured targetless search with the Commander v$version grants",
  async (workflow) => {
    const step = workflow.steps[0]!;
    if (step.type !== "agent") throw new Error("Expected a Commander agent step");
    const request = "What are the most and second most spoken languages in the world?";
    const call = { name: "search", arguments: { query: "most spoken languages in the world", operation: "find" } };
    const allowed = workflow === commanderWorkflow;
    const prepared = prepareInvocation({
      purpose: "commander",
      attribution: {
        executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb",
        stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349",
        workflowId: workflow.id,
        definitionVersion: workflow.version,
        stepId: step.id,
      },
      stepContext: step.context,
      capabilities: step.capabilities,
      value: { request },
      ceiling: { modules: ["web"], actions: [] },
    });
    const capture = captureOllama([
      { expect: "commander", reply: { toolCalls: [call] } },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
    ]);
    const forwardModelTool = vi.fn(async () => ({
      action: "web.search",
      status: "success" as const,
      summary: "Found fixture results.",
      activity: "search" as const,
    }));
    const updates: TurnUpdate[] = [];
    try {
      const { outcome } = await invokeAgent({
        prepared,
        configured: DEFAULT_CHAT_SETTINGS,
        context: { actor: "model", threadId: "test" },
        registry: { ...createRegistry([]), forwardModelTool },
        gate: createRequestGate(),
        budget: createTurnBudget({ signal: new AbortController().signal }),
        onUpdate: (update) => updates.push(update),
      });
      const search = capture.requests[0]?.body.tools?.find((tool) => tool.function.name === "search");
      if (allowed) {
        expect(search?.function.description).toContain("public web");
        expect(forwardModelTool).toHaveBeenCalledExactlyOnceWith(
          "capabilities.search",
          { ...call.arguments, target: "web" },
          expect.objectContaining({ actor: "model" }),
        );
        expect(outcome.results[0]).toMatchObject({ action: "web.search", status: "success" });
      } else {
        expect(search).toBeUndefined();
        expect(forwardModelTool).not.toHaveBeenCalled();
        expect(updates).toContainEqual(expect.objectContaining({
          type: "assistant_tools",
          toolCalls: [expect.objectContaining(call)],
        }));
        expect(outcome.results[0]).toMatchObject({ action: "search", code: "malformed_tool_call" });
      }
      expect(capture.requests[1]?.body.messages.at(-2)?.tool_calls).toEqual([
        expect.objectContaining({ function: expect.objectContaining(call) }),
      ]);
      expect(capture.remaining()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("keeps catalog discovery and invocation separate from scoped search", () => {
  expect(resolveCommanderCall({ id: "2", name: "commands", arguments: { query: "read" } })).toEqual({
    id: "2", name: "capabilities.search", arguments: { query: "read", target: "command", operation: "discover" },
  });
  const call = { id: "3", name: "invoke", arguments: { name: "files.read", args: { path: "nous:/a.md" } } };
  expect(resolveCommanderCall(call)).toEqual({ ...call, name: "actions.invoke" });
});

it("shows Commander just the complete inventory and preserves the full receipt", () => {
  const call = { id: "1", name: "search", arguments: { query: "projects", operation: "enumerate" } };
  const detail = {
    operation: "enumerate", entityKind: "project",
    items: [{ path: "garden:/a.md", title: "A", documentRole: "entity" }],
    page: { totalKnown: 1, hasMore: false }, scan: { complete: true, warnings: [] },
  };
  const result = { action: "files.search", status: "success" as const, summary: "Found 1", detail: JSON.stringify(detail) };
  expect(commanderToolResult(call, result)).toEqual({ type: "project", count: 1, complete: true, items: ["A"] });
  expect(JSON.parse(result.detail)).toEqual(detail);
  const empty = { ...detail, items: [], page: { totalKnown: 0, hasMore: false } };
  expect(commanderToolResult(call, { ...result, detail: JSON.stringify(empty) })).toEqual({
    type: "project", count: 0, complete: true, items: [],
  });
  for (const other of [
    { ...result, status: "partial" as const },
    { ...result, detail: "unreadable" },
    { ...result, detail: JSON.stringify({ ...detail, scan: { complete: false, warnings: [] } }) },
    { ...result, detail: JSON.stringify({ ...detail, scan: { complete: true, warnings: ["skipped"] } }) },
    { ...result, detail: JSON.stringify({ ...detail, page: { totalKnown: 2, hasMore: true } }) },
    { ...result, totalItems: 3 },
  ]) expect(commanderToolResult(call, other)).toBe(other);
  expect(commanderToolResult({ ...call, name: "invoke" }, result)).toBe(result);
});

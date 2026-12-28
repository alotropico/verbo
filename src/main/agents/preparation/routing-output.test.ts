import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../../shared/config";
import type { FolderCard, RoutingInventory } from "../../files/routing-inventory";
import { captureOllama } from "../../test-support/ollama-capture";
import { createRegistry } from "../../test-support/registry";
import { createRequestGate } from "../../runtime/request-gate";
import { createWorkflowRegistry } from "../../workflows/registry";
import { globalDecisionSchema } from "../decision";
import { createTurnBudget } from "../invoke";
import { bindResumeAnswer, determineWebAvailability, routeGlobalRequest } from "../routing";
import { buildProjectProjection } from "./project-projector";
import { prepareInvocation } from "./prepare-invocation";
import { intentInstructions, routingOutputSchema } from "./routing-output";

afterEach(() => vi.unstubAllGlobals());

it("offers path-free rotation only on a single-image turn and keeps visual questions conversational", () => {
  const request = { purpose: "routing" as const, request: "What is in the photo?", allowDraft: false, queuedInterruption: false, pending: [] };
  const prepared = prepareInvocation({ ...request, singleImage: true });
  const rotate = { intent: "rotate_image", degrees: -90 };
  expect(prepared.outputSchema?.parse(rotate)).toEqual(rotate);
  expect(prepared.outputSchema?.parse({ intent: "conversational" })).toEqual({ kind: "new", workflowId: "conversational" });
  for (const invalid of [{ ...rotate, path: "local.png" }, { ...rotate, degrees: 720 }, { ...rotate, degrees: "90" }])
    expect(prepared.outputSchema?.safeParse(invalid).success).toBe(false);
  expect(prepareInvocation(request).outputSchema?.safeParse(rotate).success).toBe(false);
  expect(prepareInvocation({ ...request, singleImage: true, queuedInterruption: true }).outputSchema?.safeParse(rotate).success).toBe(false);
});
const folder: FolderCard = {
  id: "work-id",
  aliases: ["work", "workspace"],
  kind: "projects",
  description: "Projects",
  read: true,
  write: false,
  defaultSave: false,
  available: true,
  directories: [],
  truncated: false,
};
const inventory: RoutingInventory = { folders: [folder], generation: 1, refreshedAt: 1, truncated: false };

describe("workflow classification", () => {
  it("requires one named, registered selection from the pending question", () => {
    const values = ["studio", "pad"];
    const pending = {
      id: "4d59ff60-b264-40f4-9246-b94640ecb165", revision: 4, workflowId: "commander", definitionVersion: 1,
      status: "awaiting_input" as const, branchAnchorId: null, currentStepId: "operate",
      question: { binding: "application_123", text: "Which tool?", expected: { type: "enum" as const, values }, required: true },
    };
    const { outputSchema } = routingOutputSchema(true, false, false, pending, values);
    const decision = globalDecisionSchema.parse(outputSchema.parse({ choice: "pad" }));
    expect(decision).toMatchObject({ kind: "resume", answer: "pad", executionId: pending.id, expectedRevision: 4 });
    expect(outputSchema.safeParse({ choice: "new-app" }).success).toBe(false);
    expect(bindResumeAnswer(decision, "Pick Pad.", [pending])).toEqual(decision);
    for (const reply of ["Notepad", "studio", "either studio or pad", "no preference"])
      expect(bindResumeAnswer(decision, reply, [pending]).kind).toBe("clarify");
    expect(outputSchema.parse({ choice: "cancel" })).toMatchObject({ kind: "cancel", expectedRevision: 4 });
  });

  it("limits proposed searches to fresh unbound requests and strict content fields", () => {
    const draft = { workflowId: "commander", query: "soil studies", topic: "science", format: "links" };
    const enabled = routingOutputSchema(false, true, true).outputSchema;
    expect(enabled.parse(draft)).toEqual(draft);
    const intent = "explain_or_advise";
    expect(enabled.parse({ intent })).toEqual({ intent });
    for (const style of ["concept", "conversation"])
      expect(enabled.parse({ intent, style })).toEqual({ intent, style });
    const request = { intent: "public_web", topic: "science", query: "soil studies" };
    expect(enabled.parse({ ...request, format: "facts" })).toEqual({ ...draft, format: "facts" });
    for (const format of ["in_depth_analysis", "answer"])
      expect(enabled.parse({ ...request, format })).toEqual({ ...draft, format: "answer" });
    for (const invalid of [{ query: "" }, { query: "x".repeat(129) }, { query: "first\nsecond" }, { target: "private" }, { topic: "other" }])
      expect(enabled.safeParse({ ...draft, ...invalid }).success).toBe(false);
    for (const schema of [routingOutputSchema(false), routingOutputSchema(true, true, true), routingOutputSchema(false, false, true)])
      expect(schema.outputSchema.safeParse(draft).success).toBe(false);
  });
  it.each([true, false])("grounds explicit project mentions without granting access (source=%s)", async (source) => {
    const request = source ? "How does Atlas compute the invoice?" : "Open Atlas in my editor.";
    const capture = captureOllama(source
      ? [{ expect: "decision.routing", reply: { content: JSON.stringify({ intent: "code_lookup", query: "billing invoice" }) } }]
      : [{ expect: "decision.routing", reply: { content: JSON.stringify({ intent: "other_local" }) } },
         { expect: "decision.routing", reply: { content: JSON.stringify({ intent: "open_project" }) } }]);
    const loadTargets = vi.fn(async () => ({ inventory, projects: buildProjectProjection({
      projects: [{ id: "atlas", alias: "atlas", path: "C:/fixture/atlas" }], scopes: [], request,
    }) }));
    const result = await routeGlobalRequest({
      request, loadTargets, localSubject: "Unrelated prior request",
      threadId: "routing", turnId: "lookup", configured: DEFAULT_CHAT_SETTINGS,
      workflows: createWorkflowRegistry().cards, pending: [], queuedInterruption: false,
      contentRefs: [], sources: [], registry: createRegistry([]), gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal, maxTools: 0 }),
    });
    expect(loadTargets).toHaveBeenCalledTimes(1);
    expect(capture.requests).toHaveLength(source ? 1 : 2);
    expect(capture.requests[0]!.body.messages.at(-1)?.content).toBe(request);
    expect(JSON.stringify(capture.requests[0]!.body)).not.toContain("C:/fixture");
    expect(result.local?.intent).toBe(source ? "code_lookup" : "open_project");
    if (source) expect(result.value.kind).toBe("clarify");
  });

  it("sends only the request for a read-only vault count and binds the vault locally", async () => {
    const request = "how many projects are there in the vault";
    const vault: FolderCard = { ...folder, id: "garden-id", kind: "obsidian", aliases: ["garden", "vault"], directories: ["projects"] };
    const capture = captureOllama([{ expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } }]);
    const result = await routeGlobalRequest({
      request,
      threadId: "routing-thread",
      turnId: "routing-turn",
      configured: {
        ...DEFAULT_CHAT_SETTINGS,
        roles: { decision: { agentId: "decision", label: "Decision", think: true, temperature: 0.1, numCtx: 16384 } },
      },
      inventory: { ...inventory, folders: [vault, { ...folder, aliases: ["projects"] }] },
      projects: buildProjectProjection({ projects: [{ id: "atlas", alias: "atlas", path: "C:/fixture/atlas" }], scopes: [] }),
      workflows: createWorkflowRegistry().cards,
      pending: [],
      queuedInterruption: false,
      contentRefs: [{ messageId: "previous", excerpt: "Prior content" }],
      sources: [{ id: "notes.decision", kind: "data", text: "Private note", audience: ["decision"] }],
      registry: createRegistry([]),
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal, maxTools: 0 }),
    });
    expect(capture.requests).toHaveLength(1);
    const { body } = capture.requests[0]!;
    expect(body.messages).toEqual([
      { role: "system", content: intentInstructions() },
      { role: "user", content: request },
    ]);
    expect(body.think).toBe(false);
    expect(body.options).toMatchObject({ temperature: 0, num_ctx: 16384 });
    expect(body.tools).toBeUndefined();
    expect(body.format).toEqual(routingOutputSchema(false).outputJsonSchema);
    expect(result).toEqual({ value: { kind: "new", workflowId: "commander", targetHint: vault.id }, corrections: 0 });
  });

  it.each([
    { registered: false, webStatus: undefined, availability: "absent", workflow: "conversational" },
    { registered: true, webStatus: { enabled: false }, availability: "disabled", workflow: "conversational" },
    { registered: true, webStatus: { enabled: true, ready: false }, availability: "offline", workflow: "commander" },
    { registered: true, webStatus: { enabled: true, ready: true }, availability: "ready", workflow: "commander" },
  ])("handles $availability web access in the backend", async ({ registered, webStatus, workflow }) => {
    const capture = captureOllama([{ expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } }]);
    const registry = createRegistry(registered ? [{ id: "web.search", description: "Fixture web search", kind: "read", approval: "none", args: z.object({}), example: {},
      execute: () => { throw new Error("Routing must never dispatch a search."); } }] : []);
    const result = await routeGlobalRequest({
      request: "Search the web for documentation", threadId: "routing-thread", turnId: "routing-turn", configured: DEFAULT_CHAT_SETTINGS,
      inventory, workflows: createWorkflowRegistry().cards, pending: [], queuedInterruption: false, contentRefs: [], sources: [],
      registry, gate: createRequestGate(), budget: createTurnBudget({ signal: new AbortController().signal }), webStatus,
    });
    expect(capture.requests[0]!.body.messages.at(-1)!.content).toBe("Search the web for documentation");
    expect(result.value).toMatchObject({ kind: "new", workflowId: workflow });
    expect(capture.requests).toHaveLength(1);
    expect(capture.remaining()).toBe(0);
  });

  it("uses the owner module ceiling without a synchronous catalog subprocess", () => {
    const registry = { ...createRegistry([]), resolve: vi.fn((): never => { throw new Error("sync resolve"); }),
      modelModules: ["web"], forwardModelTool: async () => undefined };
    expect(determineWebAvailability(registry)).toBe("ready");
    expect(determineWebAvailability(registry, { enabled: false })).toBe("disabled");
    expect(determineWebAvailability({ ...registry, modelModules: [] })).toBe("absent");
    expect(registry.resolve).not.toHaveBeenCalled();
  });

  it("drops proposed searches when public access is disabled or the request identifies local content", async () => {
    for (const [request, enabled] of [
      ["Search the web for documentation", false],
      ["Find documentation in work", true],
      ["Search my vault for references", true],
    ] as const) {
      captureOllama([{ expect: "decision.routing", reply: { content: JSON.stringify({
        workflowId: "commander", query: "documentation", topic: "general", format: "links",
      }) } }]);
      const registry = createRegistry([{ id: "web.search", description: "Fixture", kind: "read", approval: "none", args: z.object({}), example: {},
        execute: () => { throw new Error("Routing must never dispatch a search."); } }]);
      const result = await routeGlobalRequest({
        request, threadId: "test", turnId: "test", configured: DEFAULT_CHAT_SETTINGS, webContext: {},
        inventory, workflows: createWorkflowRegistry().cards, pending: [], queuedInterruption: false, contentRefs: [], sources: [],
        registry, gate: createRequestGate(), budget: createTurnBudget({ signal: new AbortController().signal }), webStatus: { enabled },
      });
      expect(result.search).toBeUndefined();
    }
  });

  it("exposes continuation choices only for a pending execution outside a queued interruption", () => {
    const id = "fa67b512-b4ed-42cf-b349-3962dd4910bf";
    const request = {
      purpose: "routing" as const,
      request: "continue",
      pending: [{
        id, revision: 2, status: "suspended" as const, workflowId: "commander", definitionVersion: 2,
        branchAnchorId: null, currentStepId: "operate",
      }],
      queuedInterruption: false,
    };
    const resume = { kind: "resume", executionId: id, expectedRevision: 2 };
    const pending = prepareInvocation(request);
    expect(pending.task).toMatchObject({ pending: [{ id, revision: 2 }] });
    expect(pending.outputSchema.parse(resume)).toEqual(resume);
    expect(pending.outputSchema.parse({ workflowId: "commander" })).toEqual({ kind: "new", workflowId: "commander" });
    const queued = prepareInvocation({ ...request, queuedInterruption: true });
    expect(queued.task).toBe(request.request);
    expect(queued.outputSchema.safeParse(resume).success).toBe(false);
    expect(routingOutputSchema(false).outputSchema.safeParse(resume).success).toBe(false);
  });

  it("admits only a single task draft for fresh work and rejects authority fields", () => {
    const draft = { workflowId: "reminder", task: "Pick up the keys", folder: "Inbox", title: "Keys" };
    const { outputSchema } = routingOutputSchema(false);
    expect(outputSchema.parse(draft)).toEqual(draft);
    for (const extra of [{ targetHint: "work" }, { command: "obsidian.delete" }, { task: "a\nb" }, { task: "" }])
      expect(outputSchema.safeParse({ ...draft, ...extra }).success).toBe(false);
    expect(routingOutputSchema(true).outputSchema.safeParse(draft).success).toBe(false);
    expect(routingOutputSchema(false, false).outputSchema.safeParse(draft).success).toBe(false);
    expect(outputSchema.parse({ workflowId: "clarify" })).toMatchObject({ kind: "clarify" });
  });

  it("keeps target and version fields out of new classifications while preserving stored decisions", () => {
    const { outputSchema } = routingOutputSchema(false);
    for (const extra of [{ targetHint: "work" }, { workflowVersion: 1 }, { hints: { target: "project" } }]) {
      expect(outputSchema.safeParse({ workflowId: "commander", ...extra }).success).toBe(false);
      expect(globalDecisionSchema.safeParse({ kind: "new", workflowId: "commander", ...extra }).success).toBe(true);
    }
  });

  it("corrects an invented inference hint instead of turning a valid inventory query into a target question", async () => {
    const capture = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander", targetHint: "ATM" }) } },
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
    ]);
    const result = await routeGlobalRequest({
      request: "What projects do you know of ATM?",
      threadId: "routing-thread",
      turnId: "routing-turn",
      configured: DEFAULT_CHAT_SETTINGS,
      inventory,
      workflows: createWorkflowRegistry().cards,
      pending: [],
      queuedInterruption: false,
      contentRefs: [],
      sources: [],
      registry: createRegistry([]),
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
    });
    expect(capture.remaining()).toBe(0);
    expect(result).toEqual({ value: { kind: "new", workflowId: "commander" }, corrections: 1 });
    expect(capture.requests.every((request) => JSON.stringify(request.body.format).includes('"enum"'))).toBe(true);
  });
});

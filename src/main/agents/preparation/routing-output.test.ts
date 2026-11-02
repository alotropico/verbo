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
import { routeGlobalRequest } from "../routing";
import { buildProjectProjection } from "./project-projector";
import { routingOutputSchema } from "./routing-output";

afterEach(() => vi.unstubAllGlobals());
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

describe("routing output identities", () => {
  it.each([
    { registered: false, webStatus: undefined, availability: "absent", workflow: "conversational" },
    { registered: true, webStatus: { enabled: false }, availability: "disabled", workflow: "conversational" },
    { registered: true, webStatus: { enabled: true, ready: false }, availability: "offline", workflow: "commander" },
    { registered: true, webStatus: { enabled: true, ready: true }, availability: "ready", workflow: "commander" },
  ])("presents the same $availability snapshot to routing inference and binding", async ({ registered, webStatus, availability, workflow }) => {
    const capture = captureOllama([{ expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } }]);
    const registry = createRegistry(registered ? [{ id: "web.search", description: "Fixture web search", kind: "read", approval: "none", args: z.object({}), example: {},
      execute: () => { throw new Error("Routing must never dispatch a search."); } }] : []);
    const result = await routeGlobalRequest({
      request: "Search the web for documentation", threadId: "routing-thread", turnId: "routing-turn", configured: DEFAULT_CHAT_SETTINGS,
      inventory, workflows: createWorkflowRegistry().cards, pending: [], queuedInterruption: false, contentRefs: [], sources: [],
      registry, gate: createRequestGate(), budget: createTurnBudget({ signal: new AbortController().signal }), webStatus,
    });
    const task = JSON.parse(capture.requests[0]!.body.messages.findLast((message) => message.role === "user")!.content);
    expect(task.availability).toEqual({ web: availability });
    expect(result.value).toMatchObject({ kind: "new", workflowId: workflow });
    expect(capture.requests).toHaveLength(1);
    expect(capture.remaining()).toBe(0);
  });
  it("allows supplied IDs and aliases, rejects invented hints even with unavailable/partial project discovery", () => {
    for (const truncated of [false, true]) {
      const schema = routingOutputSchema({ inventory: { ...inventory, truncated } });
      for (const targetHint of ["work-id", "work", "workspace"])
        expect(schema.safeParse({ kind: "new", workflowId: "commander", targetHint }).success).toBe(true);
      expect(schema.safeParse({ kind: "new", workflowId: "commander", targetHint: "ATM" }).success).toBe(false);
      expect(schema.safeParse({ kind: "new", workflowId: "commander" }).success).toBe(true);
    }
  });

  it("retains registered projects without fabricating scope access and keeps legacy decoding separate", () => {
    const projects = buildProjectProjection({ projects: [{ id: "project-id", alias: "watcher", path: "C:/fixture/watcher" }], scopes: [] });
    const schema = routingOutputSchema({ inventory: { ...inventory, folders: [] }, projects });
    expect(schema.safeParse({ kind: "new", workflowId: "commander", targetHint: "watcher" }).success).toBe(true);
    expect(schema.safeParse({ kind: "new", workflowId: "commander", targetHint: "project-id" }).success).toBe(true);
    const empty = routingOutputSchema({ inventory: { ...inventory, folders: [] } });
    expect(empty.safeParse({ kind: "new", workflowId: "commander", targetHint: "missing" }).success).toBe(false);
    // Stored/older decisions retain their canonical decoder and the existing trusted binding checks.
    expect(globalDecisionSchema.safeParse({ kind: "new", workflowId: "commander", targetHint: "legacy-alias" }).success).toBe(true);
  });

  it("corrects an invented inference hint instead of turning a valid inventory query into a target question", async () => {
    const capture = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", targetHint: "ATM" }) } },
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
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

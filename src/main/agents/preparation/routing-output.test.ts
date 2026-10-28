import { afterEach, describe, expect, it, vi } from "vitest";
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

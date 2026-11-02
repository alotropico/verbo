import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { obsidianCreateSchema, obsidianEditSchema } from "../../shared/obsidian";
import { globalDecisionSchema } from "../agents/decision";
import type { invokeAgent } from "../agents/invoke";
import { createInvocationPolicy } from "../agents/policy";
import { routingOutputSchema } from "../agents/preparation/routing-output";
import { bindFolderDecision, bindVaultRouting, type routeGlobalRequest } from "../agents/routing";
import { dispatchModelTool } from "../capabilities/registry";
import { VERBO_MIGRATIONS, migrateDatabase } from "../db/migrate";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { createAssetStore } from "../files/asset-store";
import { resolveVaultTarget, type FolderCard, type RoutingInventory } from "../files/routing-inventory";
import { viewPrepared } from "../test-support/prepared";
import { createRegistry, type Capability } from "../test-support/registry";
import { createTurnController } from "./controller";
import { createRequestGate } from "./request-gate";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";
import { resolveWorkflowTarget } from "./workflow-target";

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const gardenVault: FolderCard = {
  id: "garden-id",
  aliases: ["garden"],
  kind: "obsidian",
  description: "Personal Obsidian vault",
  read: true,
  write: true,
  defaultSave: false,
  available: true,
  directories: ["Inbox", "Notes"],
  truncated: false,
};

const desktopFolder: FolderCard = {
  id: "desktop-id",
  aliases: ["desktop"],
  kind: "none",
  description: "Desktop folder",
  read: true,
  write: true,
  defaultSave: true,
  available: true,
  directories: ["agent-files"],
  truncated: false,
};

describe("Stage D contracts — routing, discovery, canonical defaults, and schema errors", () => {
  it("preserves a selected vault with multiple vaults and lets an explicit request override the hint", () => {
    const inventory: RoutingInventory = {
      folders: [gardenVault, { ...gardenVault, id: "work-vault-id", aliases: ["work-vault"] }],
      generation: 1,
      refreshedAt: 1,
      truncated: false,
    };
    expect(bindFolderDecision(
      { kind: "new", workflowId: "obsidian", targetHint: "work-vault" },
      "Save the prepared note there",
      inventory,
      { selectedVaultId: "work-vault-id" },
    )).toMatchObject({ kind: "new", targetHint: "work-vault-id" });
    expect(bindVaultRouting(
      { kind: "new", workflowId: "obsidian", targetHint: "work-vault-id" },
      "Create the note in garden",
      inventory,
    )).toMatchObject({ kind: "new", targetHint: "garden-id" });
    expect(bindVaultRouting(
      { kind: "new", workflowId: "obsidian" },
      "Create a note in my vault",
      inventory,
    )).toMatchObject({ kind: "clarify" });
  });

  it("parses IntentHints on globalDecisionSchema and routingOutputSchema", () => {
    const singleVaultInventory: RoutingInventory = {
      folders: [gardenVault, desktopFolder],
      generation: 1,
      refreshedAt: 1,
      truncated: false,
    };
    const schema = routingOutputSchema({ inventory: singleVaultInventory });
    const parsed = schema.safeParse({
      kind: "new",
      workflowId: "obsidian",
      targetHint: "my Obsidian",
      hints: {
        kind: "write",
        target: "obsidian",
        scope: "my Obsidian",
        action: "create",
        keywords: ["test", "note"],
        contentKind: "literal",
      },
    });
    expect(parsed.success).toBe(true);
    const globalParsed = globalDecisionSchema.safeParse({
      kind: "new",
      workflowId: "conversational",
      hints: { kind: "answer", target: "none" },
    });
    expect(globalParsed.success).toBe(true);
  });

  it("resolves semantic vault aliases ('my Obsidian', 'my vault', 'Obsidian') to the unique vault and clarifies when multiple exist", () => {
    const singleVaultInventory: RoutingInventory = {
      folders: [gardenVault, desktopFolder],
      generation: 1,
      refreshedAt: 1,
      truncated: false,
    };
    const multiVaultInventory: RoutingInventory = {
      folders: [gardenVault, { ...gardenVault, id: "work-vault-id", aliases: ["work-vault"] }, desktopFolder],
      generation: 1,
      refreshedAt: 1,
      truncated: false,
    };

    const singleVaultScopes = [
      {
        id: "garden-id",
        path: "C:/vaults/garden",
        alias: "garden",
        aliases: ["garden"],
        kind: "obsidian" as const,
        description: "",
        read: true,
        write: true,
        defaultSave: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const multiVaultScopes = [
      ...singleVaultScopes,
      {
        ...singleVaultScopes[0],
        id: "work-vault-id",
        path: "C:/vaults/work",
        alias: "work-vault",
        aliases: ["work-vault"],
      },
    ];

    expect(resolveVaultTarget(singleVaultScopes, "my Obsidian")).toMatchObject({
      status: "selected",
      scope: { id: "garden-id" },
      resolvedBy: "unique-kind",
    });
    expect(resolveVaultTarget(multiVaultScopes, "my Obsidian")).toMatchObject({
      status: "clarify",
    });

    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "obsidian", targetHint: "my Obsidian" },
        "Create a note in my Obsidian",
        singleVaultInventory,
      ),
    ).toMatchObject({ kind: "new", workflowId: "obsidian", targetHint: "garden-id" });

    const multiResolved = bindVaultRouting(
      { kind: "new", workflowId: "obsidian", targetHint: "my Obsidian" },
      "Create a note in my Obsidian",
      multiVaultInventory,
    );
    expect(multiResolved.kind === "new" ? multiResolved.targetHint : undefined).toBeUndefined();

    expect(
      bindFolderDecision(
        {
          kind: "new",
          workflowId: "obsidian",
          targetHint: "my vault",
          hints: { kind: "write", target: "obsidian", action: "create" },
        },
        "Create a note in my vault",
        singleVaultInventory,
      ),
    ).toMatchObject({
      kind: "new",
      workflowId: "obsidian",
      targetHint: "garden-id",
      hints: { kind: "write", target: "obsidian", action: "create" },
    });

    const targetRes = resolveWorkflowTarget({
      vault: true,
      target: "my Obsidian",
      scopes: singleVaultScopes,
    });
    expect(targetRes).toMatchObject({
      scope: { id: "garden-id" },
      snapshot: { id: "garden-id", resolvedBy: "unique-kind" },
    });
  });

  it("collapses simple direct-answer conversational v2 turns from 3 LLM calls to 2 (Decision + Direct reply)", async () => {
    mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
    const directory = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-31-stage-d-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','StageD',1,1)").run();

    const assets = createAssetStore(database, join(directory, "assets"));
    const registry = createRegistry([]);
    const modelCalls: Array<{ agentId: string; purpose: string }> = [];

    const invoke: typeof invokeAgent = async (input) => {
      modelCalls.push({ agentId: viewPrepared(input).agentId, purpose: input.prepared.purpose });
      return {
        output: viewPrepared(input).outputSchema.parse({ body: "2 + 2 is 4." }),
        outcome: {
          stop: "completed",
          content: '{"body":"2 + 2 is 4."}',
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      };
    };

    const route: typeof routeGlobalRequest = async () => ({
      value: {
        kind: "new",
        workflowId: "conversational",
        workflowVersion: 2,
        hints: { kind: "answer", target: "none" },
      },
      corrections: 0,
    });

    const controller = createTurnController({
      database,
      dispatcher: createTurnDispatcher(database),
      retryDelays: [],
      work: (input) =>
        runWorkflowTurn({
          ...input,
          database,
          settings: DEFAULT_CHAT_SETTINGS,
          assets,
          registry,
          gate: createRequestGate(),
          inventory: { folders: [], truncated: false, generation: 1, refreshedAt: 1 },
          awaitDecision: undefined,
          invoke,
          route,
        }),
    });

    await controller.admitTurn(
      {
        threadId: "thread",
        userMessageId: "u1",
        assistantMessageId: "a1",
        source: "typed",
        admission: "immediate",
        text: "What is 2 + 2?",
        attachmentIds: [],
      },
      () => undefined,
    ).completion;

    // Only 1 invokeAgent call ("conversational" for direct-reply) beyond routeGlobalRequest; "assess" did NOT call LLM!
    expect(modelCalls).toEqual([{ agentId: "conversational", purpose: "conversational" }]);
    const execution = createWorkflowExecutionStore(database).list("thread")[0]!;
    expect(execution.status).toBe("completed");
    expect(execution.checkpoint.outputs.assess).toEqual({ value: "direct" });
  });

  it("lets a retrieval-shaped request without hints reach the assessment model instead of answering directly", async () => {
    mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
    const directory = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-31-stage-d-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','StageD',1,1)").run();

    const assets = createAssetStore(database, join(directory, "assets"));
    const registry = createRegistry([]);
    const modelCalls: Array<{ agentId: string; purpose: string }> = [];

    const invoke: typeof invokeAgent = async (input) => {
      modelCalls.push({ agentId: viewPrepared(input).agentId, purpose: input.prepared.purpose });
      // The assessment invocation is a constrained choice; the reply after it is prose.
      const assessing = viewPrepared(input).outputSchema.safeParse({ value: "direct" }).success;
      return {
        output: viewPrepared(input).outputSchema.parse(assessing ? { value: "direct" } : { body: "2 + 2 is 4." }),
        outcome: {
          stop: "completed",
          content: '{"body":"2 + 2 is 4."}',
          results: [],
          rounds: 1,
          toolRequests: 0,
          removedCount: 0,
        },
      };
    };

    const route: typeof routeGlobalRequest = async () => ({
      value: {
        kind: "new",
        workflowId: "conversational",
        workflowVersion: 2,
      },
      corrections: 0,
    });

    const controller = createTurnController({
      database,
      dispatcher: createTurnDispatcher(database),
      retryDelays: [],
      work: (input) =>
        runWorkflowTurn({
          ...input,
          database,
          settings: DEFAULT_CHAT_SETTINGS,
          assets,
          registry,
          gate: createRequestGate(),
          inventory: { folders: [], truncated: false, generation: 1, refreshedAt: 1 },
          awaitDecision: undefined,
          invoke,
          route,
        }),
    });

    await controller.admitTurn(
      {
        threadId: "thread",
        userMessageId: "u1",
        assistantMessageId: "a1",
        source: "typed",
        admission: "immediate",
        text: "Find the official documentation for the Obsidian CLI.",
        attachmentIds: [],
      },
      () => undefined,
    ).completion;

    // The assessment model decides; a retrieval-shaped question is not silently answered from training data.
    expect(modelCalls).toHaveLength(2);
  });

  it("distinguishes mutually exclusive content vs contentRef errors on obsidianCreateSchema and obsidianEditSchema", () => {
    const validUuid = "00000000-0000-4000-8000-000000000001";
    const bothCreate = obsidianCreateSchema.safeParse({
      vault: "garden",
      path: "Inbox/Note.md",
      content: "Hello",
      contentRef: validUuid,
    });
    expect(bothCreate.success).toBe(false);
    if (!bothCreate.success) {
      expect(bothCreate.error.issues[0]?.message).toContain("never both");
    }

    const neitherCreate = obsidianCreateSchema.safeParse({
      vault: "garden",
      path: "Inbox/Note.md",
    });
    expect(neitherCreate.success).toBe(false);
    if (!neitherCreate.success) {
      expect(neitherCreate.error.issues[0]?.message).toContain("Supply content or contentRef");
    }

    const bothEdit = obsidianEditSchema.safeParse({
      vault: "garden",
      path: "Inbox/Note.md",
      revision: "a".repeat(64),
      content: "Hello",
      contentRef: validUuid,
    });
    expect(bothEdit.success).toBe(false);
    if (!bothEdit.success) {
      expect(bothEdit.error.issues[0]?.message).toContain("never both");
    }
  });

  it("returns suggestedInvocation and mutuallyExclusive in capabilities.search and actionable unknown_tool guidance when a command ID is called directly", async () => {
    const obsidianCreateCap: Capability = {
      id: "obsidian.create",
      description: "Create a new note in an Obsidian vault",
      kind: "mutation",
      approval: "none",
      example: { vault: "garden", path: "Inbox/Test.md", contentRef: "asset-12345678" },
      args: z.object({ vault: z.string(), path: z.string(), contentRef: z.string().optional() }).strict(),
      execute: () => ({ action: "obsidian.create", status: "success", summary: "Created note." }),
    };

    const registry = createRegistry([obsidianCreateCap]);
    const policy = createInvocationPolicy({
      id: "inv-stage-d",
      agentId: "commander",
      allowed: { modules: ["obsidian"], actions: [] },
      discoverable: { modules: ["obsidian"], actions: [] },
      exposed: true,
      forbidden: [],
    });

    const searchRes = await dispatchModelTool(
      registry,
      "capabilities.search",
      { query: "obsidian.create", target: "obsidian", operation: "create" },
      { actor: "model", threadId: "t1", invocation: policy },
    );
    expect(searchRes.status).toBe("success");
    const parsedDetail = JSON.parse(searchRes.detail ?? "{}") as { matches: Array<Record<string, unknown>> };
    const match = parsedDetail.matches.find((m) => m.id === "obsidian.create");
    expect(match).toBeDefined();
    expect(match?.mutuallyExclusive).toEqual([["content", "contentRef"]]);
    expect(match?.suggestedInvocation).toEqual({
      name: "actions.invoke",
      args: {
        name: "obsidian.create",
        args: { vault: "garden", path: "Inbox/Test.md", contentRef: "asset-12345678" },
      },
    });

    const directToolCallRes = await dispatchModelTool(
      registry,
      "obsidian.create",
      { vault: "garden", path: "Inbox/Test.md", contentRef: "asset-12345678" },
      { actor: "model", threadId: "t1", invocation: policy },
    );
    expect(directToolCallRes.status).toBe("error");
    expect(directToolCallRes.code).toBe("unknown_tool");
    expect(directToolCallRes.summary).toContain("Call tool 'actions.invoke'");
    expect(directToolCallRes.data).toEqual({
      suggestedInvocation: {
        name: "actions.invoke",
        args: {
          name: "obsidian.create",
          args: { vault: "garden", path: "Inbox/Test.md", contentRef: "asset-12345678" },
        },
      },
    });
  });
});

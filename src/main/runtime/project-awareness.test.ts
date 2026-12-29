import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createAssetStore } from "../files/asset-store";
import * as bridge from "../alo/client";
import type { ScopeStore } from "../db/scopes";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { registryForDatabase } from "../capabilities/catalog";
import { captureOllama, type CapturedRequest, type OllamaBody, type ScriptStep } from "../test-support/ollama-capture";
import { readOwnerProjectSnapshot } from "../files/project-snapshot";
import { trialTimeout } from "../hidden-test";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";

const ui = { actor: "ui" as const, threadId: "project-awareness" };

describe("registered-project awareness reaches real routing (R-08 Gate 3)", () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const db of databases.splice(0)) db.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function folder(name: string): string {
    const root = mkdtempSync(join(tmpdir(), `verbo-awareness-${name}-`));
    directories.push(root);
    return root;
  }
  // Use the same isolated owner as the turn. Starting a new CLI per setting
  // makes fixture setup depend on disk load and obscures routing failures.
  async function applyScopes(args: Parameters<ScopeStore["apply"]>[0]): Promise<ReturnType<ScopeStore["list"]>> {
    const result = await bridge.aloCall({ method: "settings.scopes.apply", context: ui, args }) as ReturnType<ScopeStore["apply"]>;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.summary);
    return result.scopes;
  }

  async function registerProject(alias: string, path: string): Promise<void> {
    const added = await bridge.aloCall({ method: "settings.projects.add", context: ui, args: { alias, path } }) as { ok?: boolean };
    expect(added.ok).toBe(true);
  }

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function setup(options: { projectSnapshot?: Parameters<typeof runWorkflowTurn>[0]["projectSnapshot"] } = {}) {
    const directory = folder("fixture");
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Awareness',1,1)").run();
    const registry = registryForDatabase(database);
    const assets = createAssetStore(database, join(directory, "assets"));
    const gate = createRequestGate();
    const events: ChatEvent[] = [];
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
          gate,
          awaitDecision: undefined,
          ...(options.projectSnapshot ? { projectSnapshot: options.projectSnapshot } : {}),
        }),
    });
    const envelope = {
      threadId: "thread",
      userMessageId: "user-one",
      assistantMessageId: "assistant-one",
      source: "typed" as const,
      admission: "immediate" as const,
      text: "What projects do you know of ATM?",
      attachmentIds: [],
    };
    const run = async (text: string, script: ScriptStep[], overrides: Partial<typeof envelope> = {}): Promise<CapturedRequest[]> => {
      // Surface fixture assertion errors even when the workflow handles a failed model call.
      let failure: unknown;
      const capture = captureOllama(script.map(({ expect, reply }) => ({
        expect,
        reply: (body: OllamaBody): CapturedRequest["reply"] => {
          try { return typeof reply === "function" ? reply(body) : reply; }
          catch (error) { failure ??= error; throw error; }
        },
      })));
      await controller.admitTurn({ ...envelope, ...overrides, text }, (event) => events.push(event)).completion;
      if (failure) throw failure;
      expect(capture.remaining()).toBe(0);
      return capture.requests;
    };
    return { database, run, events, directory };
  }

  it("classifies before any Alo call and uses the inline result for a fresh vault search", async () => {
    const vault = folder("vault");
    await applyScopes({
      removeIds: [], updates: [],
      additions: [{ alias: "garden", path: vault, kind: "obsidian", read: true, write: false, defaultSave: false }],
    });
    const asyncCalls = vi.spyOn(bridge, "aloCall");
    const syncCalls = vi.spyOn(bridge, "aloCallSync");
    const calls = (): string[] => [...asyncCalls.mock.calls, ...syncCalls.mock.calls].map(([call]) => call.method);
    const checkpoints: string[][] = [];
    const fixture = setup();
    const requests = await fixture.run("how many projects are there in the vault", [
      { expect: "decision.routing", reply: () => {
        checkpoints.push(calls());
        return { content: JSON.stringify({ workflowId: "commander" }) };
      } },
      { expect: "commander", reply: () => {
        checkpoints.push(calls());
        return { toolCalls: [{ name: "search", arguments: { query: "projects", operation: "enumerate" } }] };
      } },
      { expect: "commander", reply: () => {
        checkpoints.push(calls());
        return { content: "There are 0 projects in the vault." };
      } },
    ]);
    expect(requests.map((r) => r.label)).toEqual(["decision.routing", "commander", "commander"]);
    expect(checkpoints).toEqual([[], ["routing.snapshot"], ["routing.snapshot", "tool"]]);
    expect(syncCalls).not.toHaveBeenCalled();
    expect(calls()).toEqual(["routing.snapshot", "tool"]);
    expect(fixture.events.some((event) => event.type === "delta" && event.text.includes("0 projects"))).toBe(true);
    expect(JSON.parse(requests[1]!.body.messages[1]!.content).target).toEqual({ type: "obsidian", root: "garden:/" });
    expect(fixture.events.some((event) => event.type === "turn_status" && event.stop === "completed")).toBe(true);
  }, 60_000);

  it("replays the Verbo implementation lookup inside its registered checkout", async () => {
    const fixture = setup();
    const workspace = folder("projects");
    const project = join(workspace, "alotropico", "verbo");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "lookup.ts"), 'export const commands = { "capabilities.search": searchRegisteredCommands };');
    writeFileSync(join(project, "src", "usage.ts"), 'export const lookupName = "capabilities.search";');
    writeFileSync(join(workspace, "sibling.ts"), '// capabilities.search outside the selected project');
    await registerProject("verbo", project);
    await applyScopes({
      removeIds: [], updates: [],
      additions: [{ alias: "projects", kind: "projects", path: workspace, read: true, write: false, defaultSave: false }],
    });
    const root = "projects:/alotropico/verbo";
    const request = "In my Verbo project, find where capabilities.search is implemented. Tell me which files contain the implementation and briefly explain what it does. Don't modify anything.";
    const answer = "src/lookup.ts binds capabilities.search to searchRegisteredCommands.";
    await fixture.run(request, [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      { expect: "commander", reply: (body) => {
        expect(JSON.parse(body.messages.at(-1)!.content).target).toEqual({ type: "code", root, symbol: "capabilities.search" });
        expect(body.tools?.map((tool) => tool.function.name)).toEqual(["search"]);
        return { toolCalls: [{ name: "search", arguments: { target: "web", operation: "find", query: "Verbo project capabilities.search implementation" } }] };
      } },
      { expect: "commander", reply: (body) => {
        expect(body.tools?.map((tool) => tool.function.name)).toEqual(["search", "read"]);
        const hits = body.messages.at(-1)!.content;
        expect(hits).toContain("src/lookup.ts");
        expect(hits).toContain("src/usage.ts");
        expect(hits).not.toContain("sibling.ts");
        return { toolCalls: [{ name: "read", arguments: { path: root + "/src/lookup.ts" } }] };
      } },
      { expect: "commander", reply: (body) => {
        expect(body.messages.at(-1)!.content).toContain("searchRegisteredCommands");
        return { content: answer };
      } },
    ]);
    expect(fixture.events.flatMap((event) => event.type === "tool_result" ? [event.result.action] : [])).toEqual(["files.search", "files.read"]);
    expect(fixture.events.flatMap((event) => event.type === "delta" ? [event.text] : []).join("")).toContain(answer);
  }, 60_000);

  it("recovers the first project search and follows the recorded definition-only reply through the bridge to Alo", async () => {
    const fixture = setup();
    const workspace = folder("trace");
    const project = join(workspace, "alotropico", "verbo");
    const adapter = "src/main/runtime/commander-tools.ts";
    const bridgePath = "src/main/alo/registry.ts";
    const owner = "fixtures/owner/dist/engine/registry.js";
    const symbol = "capabilities.search";
    // Reproduce the first page and first read of the recorded local Qwen run.
    const hits = [
      "docs/alo-extraction.md",
      "docs/project-handoff.md",
      "docs/turn-runtime.md",
      "README.md",
      "src/main/agents/preparation/commander-prompt.test.ts",
      "src/main/alo/bridge.test.ts",
      "src/main/alo/registry-exchange.test.ts",
      "src/main/alo/registry.ts",
      "src/main/db/turn-events.test.ts",
      "src/main/runner/registry.ts",
      "src/main/runtime/agent-audit.test.ts",
      "src/main/runtime/commander-tools.ts",
    ];
    for (const path of [...hits, owner]) {
      const destination = join(project, path);
      mkdirSync(dirname(destination), { recursive: true });
      if (path === owner) copyFileSync(join(dirname(process.env.VERBO_ALO_ENTRY!), "../engine/registry.js"), destination);
      // The recorded run follows an in-project link. Keep the simulated owner inside this test's scope.
      else if (path === bridgePath)
        writeFileSync(destination, readFileSync(path, "utf8").replace("../../../../alo/src/engine/registry.ts", "../../../" + owner));
      else if (path === adapter) copyFileSync(path, destination);
      else writeFileSync(destination, "// Reference to " + symbol);
    }
    await registerProject("verbo", project);
    await applyScopes({
      removeIds: [], updates: [],
      additions: [{ alias: "projects", kind: "projects", path: workspace, read: true, write: false, defaultSave: false }],
    });
    const stale = "Based on the search results, `capabilities.search` is implemented in the file **`projects:/alotropico/verbo/src/main/runtime/commander-tools.ts`**.\n\nThis file defines the tool definitions that are exposed to the model. Specifically, it contains:\n\n1.  **Tool Definitions**: It defines two main tools named `search`:\n    *   `SCOPED_SEARCH_TOOL`: A tool for searching within a specific target (like project source files). Its description states: \"Search within the supplied target.\"\n    *   `PUBLIC_SEARCH_TOOL`: A tool for searching the public web. Its description states: \"Search the public web for public information...\"\n\n2.  **Dynamic Tool Selection**: The function `commanderToolDefinitions` determines which tools to expose based on the context (e.g., whether the scope is a project code or an alias).\n    *   If the scope is a project code, it exposes a `search` tool that searches \"this project’s source files for a literal identifier.\"\n    *   Otherwise, it may expose the `PUBLIC_SEARCH_TOOL` if public search is enabled.\n\nIn summary, `capabilities.search` is not a single monolithic implementation but rather a set of tool definitions that allow the model to perform different types of searches depending on the context (local code vs. public web).";
    const search = (path?: string): CapturedRequest["reply"] => ({ toolCalls: [{ name: "search", arguments: { query: symbol, ...(path ? { path } : {}) } }] });
    const read = (path: string, startLine?: number): CapturedRequest["reply"] => ({ toolCalls: [{ name: "read", arguments: { path, startLine } }] });
    const detail = (body: OllamaBody): { items: { path: string }[]; text: string; endLine: number } => JSON.parse(JSON.parse(body.messages.at(-1)!.content).detail);
    const answer = `${adapter} maps Commander calls to ${symbol}. ${bridgePath} forwards the tool frame to Alo. In Alo's src/engine/registry.ts, dispatchModelTool searches the command catalog or resolves a target and invokes the corresponding retrieval command. Local code uses files.search. Explicit web retrieval uses web.search.`;
    const request = "In my Verbo project, find where capabilities.search is implemented. Tell me which files contain the implementation and briefly explain what it does. Don't modify anything.";
    await fixture.run(request, [
      { expect: "decision.routing", reply: { content: JSON.stringify({ choice: "other", fields: ["synthesize"] }) } },
      // Replay the interactive tool loop after the catalog and project probes defer.
      { expect: "decision.routing", reply: { content: JSON.stringify({ intent: "other_local" }) } },
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      // The failing run retained the rejection sequence but omitted the submitted arguments.
      // Supplying target.root as the optional file path reproduces the same rejection on the old adapter.
      { expect: "commander", reply: (body) => {
        const target = JSON.parse(body.messages.at(-1)!.content).target;
        expect(body.tools?.map((tool) => tool.function)).toEqual([
          expect.objectContaining({ name: "search", parameters: { type: "object", properties: {}, additionalProperties: false } }),
        ]);
        return search(target.root);
      } },
      { expect: "commander", reply: (body) => {
        expect(detail(body).items.map((hit: { path: string }) => hit.path)).toContain("projects:/alotropico/verbo/" + adapter);
        return read(adapter, 1);
      } },
      { expect: "commander", reply: { content: stale } },
      { expect: "commander", reply: (body) => {
        expect(body.messages.at(-1)!.content).toContain(adapter);
        return search(adapter);
      } },
      { expect: "commander", reply: read(adapter) },
      { expect: "commander", reply: (body) => {
        expect(detail(body).text).toContain('name: "capabilities.search"');
        expect(detail(body).text).toContain("../alo/registry.ts");
        const next = JSON.parse(body.messages.at(-1)!.content).suggestedSearch;
        expect(next).toEqual({ query: symbol, path: bridgePath });
        return search(next.path);
      } },
      { expect: "commander", reply: read(bridgePath) },
      { expect: "commander", reply: (body) => {
        const excerpt = detail(body);
        expect(JSON.parse(body.messages.at(-1)!.content).suggestedSearch).toEqual({ query: symbol, path: owner });
        expect(excerpt.text).toContain(owner);
        expect(excerpt.text).toContain("dispatchModelTool");
        // Request both known paths together to stay within the turn's inference budget.
        return { toolCalls: [
          { name: "read", arguments: { path: bridgePath, startLine: excerpt.endLine + 1 } },
          { name: "search", arguments: { query: symbol, path: owner } },
        ] };
      } },
      { expect: "commander", reply: (body) => {
        expect(detail({ ...body, messages: body.messages.slice(0, -1) }).text).toContain('aloCall({ method: "tool", name, args');
        expect(detail(body).items.map((hit) => hit.path)).toContain("projects:/alotropico/verbo/" + owner);
        return read(owner);
      } },
      { expect: "commander", reply: (body) => {
        const excerpt = detail(body);
        expect(excerpt.text).toContain('if (name === "capabilities.search")');
        expect(excerpt.text).toContain("registry.search(");
        return read(owner, excerpt.endLine + 1);
      } },
      { expect: "commander", reply: (body) => {
        const code = detail(body).text;
        for (const fragment of ["web.search", "files.search", "registry.invoke(action, args"]) expect(code).toContain(fragment);
        return { content: answer };
      } },
    ]);
    const actions = fixture.events.flatMap((event) => event.type === "tool_result" ? [event.result.action] : []);
    expect(actions[0]).toBe("files.search");
    expect(new Set(actions)).toEqual(new Set(["files.search", "files.read"]));
    const published = fixture.events.flatMap((event) => event.type === "delta" ? [event.text] : []).join("");
    expect(published).toContain(answer);
    expect(published).not.toContain(stale);
  }, trialTimeout(60_000, 240_000));

  it("keeps the project inventory local and does not invent a folder for ATM", async () => {
    const atlas = folder("atlas");
    const nolink = folder("nolink");
    await registerProject("Atlas", atlas);
    await registerProject("Nolink", nolink);
    // Atlas has read access through an enclosing scope; Nolink is registered without any file access.
    await applyScopes({
      removeIds: [],
      updates: [],
      additions: [{ alias: "atlas-files", path: atlas, read: true, write: false, defaultSave: false }],
    });
    const fixture = setup();
    const requests = await fixture.run("What projects do you know of ATM?", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander", targetHint: "ATM" }) } },
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "invoke", arguments: { name: "projects.list", args: {} } }] } },
      { expect: "commander", reply: { content: "I know Atlas and Nolink." } },
    ]);
    expect(requests[0]!.body.messages.at(-1)!.content).toBe("What projects do you know of ATM?");
    expect(JSON.stringify(requests[0]!.body)).not.toContain("atlas-files");
    expect(requests.filter((request) => request.label === "decision.routing")).toHaveLength(2);
    // No invented folder target: the execution started without a target.
    const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
    expect(execution.workflowId).toBe("commander");
    expect(execution.parameters.target).toBeNull();
    expect(fixture.events.some((event) => event.type === "delta" && event.text.includes("Which folder"))).toBe(false);
  }, 60_000);

  it("same-count edits change the owner snapshot version through the real Alo owner", async () => {
    const root = folder("edit");
    await registerProject("Edited", root);
    const first = await readOwnerProjectSnapshot();
    expect(first.status).toBe("ok");
    const scopes = await applyScopes({
      removeIds: [],
      updates: [],
      additions: [{ alias: "edit-scope", path: root, read: true, write: false, defaultSave: false }],
    });
    const second = await readOwnerProjectSnapshot();
    const id = scopes[0]!.id;
    await applyScopes({
      removeIds: [],
      additions: [],
      updates: [{ id, alias: "edit-scope", read: true, write: true, defaultSave: false, kind: "none" }],
    });
    const third = await readOwnerProjectSnapshot();
    if (first.status !== "ok" || second.status !== "ok" || third.status !== "ok") throw new Error("snapshot unavailable");
    expect(new Set([first.sourceVersion, second.sourceVersion, third.sourceVersion]).size).toBe(3);
    expect(first.projects).toHaveLength(second.projects.length);
  }, 60_000);

  it("does not inject stale project discovery into a classification", async () => {
    const fixture = setup({ projectSnapshot: () => ({ status: "stale", code: "stale_state", attempts: 3 }) });
    const requests = await fixture.run("Explain what Obsidian is", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "A note app." }) } },
    ]);
    expect(requests[0]!.body.messages.at(-1)!.content).toBe("Explain what Obsidian is");
    expect(JSON.stringify(requests[0]!.body)).not.toContain("stale_state");
    expect(JSON.stringify(requests[0]!.body.format)).not.toContain('"targetHint"');
  }, 60_000);
});

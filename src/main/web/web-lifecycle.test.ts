import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { createServiceManager, type ServiceManager } from "../services/service-manager";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createAssetStore } from "../files/asset-store";
import { registryForDatabase } from "../capabilities/catalog";
import { captureOllama, type CapturedRequest, type ScriptStep } from "../test-support/ollama-capture";
import { startPythonWebHost, pythonAvailable, type PythonWebHost } from "../test-support/web-host";
import { createWebClient, type WebClient } from "./client";
import { createRequestGate } from "../runtime/request-gate";
import { createTurnController } from "../runtime/controller";
import { createTurnDispatcher } from "../runtime/turn-dispatcher";
import { runWorkflowTurn } from "../runtime/workflow-runner";

const state = vi.hoisted(() => ({
  manager: undefined as unknown as ServiceManager,
  client: undefined as unknown as WebClient,
  tokenPath: "",
  settings: { engines: ["duckduckgo", "wikipedia"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 4000 },
}));
vi.mock("../services/service-host", () => ({ serviceManager: async () => state.manager }));
vi.mock("./client", async (importOriginal) => ({ ...(await importOriginal<typeof import("./client")>()), webClient: () => state.client }));
vi.mock("./settings-store", () => ({ loadWebSettings: () => state.settings }));
vi.mock("./token-path", () => ({ webTokenPath: () => state.tokenPath, readWebToken: () => null }));

import { productionWebBindingResolver } from "./compose";

const ROWS = [
  { title: "Verified documentation", url: "https://example.com/verified", snippet: "The documented fact.", engine: "duckduckgo" },
  { title: "Second", url: "https://example.com/second", snippet: "More.", engine: "wikipedia" },
];

describe.skipIf(!pythonAvailable)("production web lifecycle: on-demand start through the composed resolver (R-02 Gate 4)", () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];
  let host: PythonWebHost | undefined;
  let starts = 0;
  let spawned: PythonWebHost[] = [];

  beforeEach(() => {
    starts = 0;
    spawned = [];
    host = undefined;
    // A manager whose supervisor "starts" the real Python service on demand; a stale token file is irrelevant.
    state.manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "t" }),
      spawnOllama: () => ({ pid: 1, kill: () => undefined }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "", pid: null, owned: false }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "" }),
      ensureWeb: async () => {
        starts += 1;
        host = await startPythonWebHost({ results: ROWS });
        spawned.push(host);
        state.tokenPath = host.tokenPath;
        state.client = createWebClient({
          baseUrl: host.baseUrl,
          token: host.token,
          getSettings: () => state.settings as never,
        });
        process.env.VERBO_WEB_BASE_URL = host.baseUrl;
        return { mode: "started", detail: "Web search service started.", pid: host.port, owned: true };
      },
      stopWebSpawned: () => void spawned.forEach((entry) => void entry.stop()),
      stopWebVerified: async () => ({ ok: true, summary: "Stopped web." }),
    });
  });

  afterEach(async () => {
    delete process.env.VERBO_WEB_BASE_URL;
    vi.unstubAllGlobals();
    for (const db of databases.splice(0)) db.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    await Promise.all(spawned.map((entry) => entry.stop()));
  });

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function setup() {
    const directory = mkdtempSync(join(tmpdir(), "verbo-web-lifecycle-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Web',1,1)").run();
    const registry = registryForDatabase(database);
    const assets = createAssetStore(database, join(directory, "assets"));
    const gate = createRequestGate();
    const events: ChatEvent[] = [];
    const resolver = productionWebBindingResolver("app-path");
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
          inventory: { folders: [], truncated: false, generation: 1, refreshedAt: 1 },
          awaitDecision: undefined,
          resolveWebBinding: resolver,
        }),
    });
    const run = async (text: string, script: ScriptStep[]): Promise<CapturedRequest[]> => {
      const capture = captureOllama(script);
      await controller.admitTurn(
        {
          threadId: "thread",
          userMessageId: "u1",
          assistantMessageId: "a1",
          source: "typed",
          admission: "immediate",
          text,
          attachmentIds: [],
        },
        (event) => events.push(event),
      ).completion;
      expect(capture.remaining()).toBe(0);
      return capture.requests;
    };
    return { run, events, database };
  }

  const webScript = (reply: ScriptStep["reply"]): ScriptStep[] => [
    { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
    { expect: "commander", reply: reply },
  ];

  it("starts the service once on demand for an admitted web.search and dispatches a verified, instance-bound search", async () => {
    const fixture = setup();
    expect(starts).toBe(0);
    const requests = await fixture.run("Search the web for Verbo documentation", [
      ...webScript({ toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: "Verbo documentation" } } }] }),
      {
        expect: "commander",
        reply: { content: JSON.stringify({ findings: ["Verified documentation: https://example.com/verified"], receiptIds: [] }) },
      },
      { expect: "responder", reply: { content: JSON.stringify({ text: "See https://example.com/verified." }) } },
    ]);
    expect(requests.map((request) => request.label)).toEqual(["decision.routing", "commander", "commander", "responder"]);
    expect(starts).toBe(1);
    const calls = host!.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ query: "Verbo documentation", engines: ["duckduckgo", "wikipedia"], timeout_ms: 4000 });
    const toolResult = fixture.events.find(
      (event) => event.type === "tool_result" && event.name === "actions.invoke" && event.result.action === "web.search",
    );
    expect(toolResult).toBeDefined();
    if (toolResult?.type === "tool_result") {
      expect(toolResult.result.status).toBe("success");
      expect(JSON.stringify(toolResult.result.data)).toContain("https://example.com/verified");
    }
  }, 90_000);

  it("does not start the service for ordinary conversation or discovery alone", async () => {
    const fixture = setup();
    await fixture.run("Explain what Obsidian is", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational", workflowVersion: 1 }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "A note app." }) } },
    ]);
    expect(starts).toBe(0);
    const second = setup();
    const discoveryRequests = await second.run("Find out which commands exist", [
      ...webScript({ toolCalls: [{ name: "capabilities.search", arguments: { query: "web search" } }] }),
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["discovered"], receiptIds: [] }) } },
    ]);
    expect(discoveryRequests.map((request) => request.label)).toEqual(["decision.routing", "commander", "commander"]);
    expect(starts).toBe(0);
  }, 90_000);

  it("never dispatches when the user stopped web: the stored token and a prior run do not revive it", async () => {
    const fixture = setup();
    await state.manager.stop("web");
    const requests = await fixture.run("Search the web for Verbo documentation", [
      ...webScript({ toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: "Verbo documentation" } } }] }),
    ]);
    expect(requests.map((request) => request.label)).toEqual(["decision.routing", "commander"]);
    expect(starts).toBe(0);
    expect(host).toBeUndefined();
    const result = fixture.events.find((event) => event.type === "tool_result" && event.result.action === "web.search");
    expect(result?.type === "tool_result" && result.result).toMatchObject({ status: "error", code: "web_stopped" });
  }, 90_000);
});

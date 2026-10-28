import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { organicResultSchema } from "../../shared/web";
import type { ChatEvent } from "../../shared/chat-ipc";
import { createServiceManager, type ServiceManager } from "../services/service-manager";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createAssetStore } from "../files/asset-store";
import { registryForDatabase } from "../capabilities/catalog";
import { captureOllama, type ScriptStep } from "../test-support/ollama-capture";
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
  settings: { engines: ["wikipedia", "brave", "bing"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 10000 },
}));
vi.mock("../services/service-host", () => ({ serviceManager: async () => state.manager }));
vi.mock("./client", async (importOriginal) => ({ ...(await importOriginal<typeof import("./client")>()), webClient: () => state.client }));
vi.mock("./settings-store", () => ({ loadWebSettings: () => state.settings }));
vi.mock("./token-path", () => ({ webTokenPath: () => state.tokenPath, readWebToken: () => null }));

import { productionWebBindingResolver } from "./compose";

// Genuine network evidence: the real service with real engines, started on demand through the production
// lifecycle and resolver, queried through the real bundled Alo command runtime. Opt in with VERBO_WEB_LIVE=1.
describe.skipIf(!pythonAvailable || process.env.VERBO_WEB_LIVE !== "1")("live native web search through the production path", () => {
  let host: PythonWebHost | undefined;
  const cleanup: (() => void)[] = [];
  afterEach(async () => {
    delete process.env.VERBO_WEB_BASE_URL;
    for (const entry of cleanup.splice(0)) entry();
    await host?.stop();
  });

  it("returns real, instance-bound results for an admitted web.search", async () => {
    // The global test fixture selects sibling Alo source by default. This release gate must use
    // the installed command owner that the packaged app actually launches.
    const runtime = {
      node: resolve("resources/alo/node.exe"),
      entry: resolve("resources/alo/app/node_modules/alo/dist/cli/main.js"),
    };
    vi.stubEnv("VERBO_ALO_NODE", runtime.node);
    vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
    state.manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "t" }),
      spawnOllama: () => ({ pid: 1, kill: () => undefined }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "", pid: null, owned: false }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "" }),
      ensureWeb: async () => {
        host = await startPythonWebHost({ live: true });
        state.tokenPath = host.tokenPath;
        state.client = createWebClient({ baseUrl: host.baseUrl, token: host.token, getSettings: () => state.settings as never });
        process.env.VERBO_WEB_BASE_URL = host.baseUrl;
        return { mode: "started", detail: "Web search service started.", pid: host.port, owned: true };
      },
      stopWebSpawned: () => void host?.stop(),
      stopWebVerified: async () => ({ ok: true, summary: "Stopped web." }),
    });
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "verbo-web-live-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    cleanup.push(() => database.close());
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Web',1,1)").run();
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
          assets: createAssetStore(database, join(directory, "assets")),
          registry: registryForDatabase(database),
          gate: createRequestGate(),
          inventory: { folders: [], truncated: false, generation: 1, refreshedAt: 1 },
          awaitDecision: undefined,
          resolveWebBinding: productionWebBindingResolver("app-path"),
        }),
    });
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      {
        expect: "commander",
        reply: {
          toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: "python programming language" } } }],
        },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Searched the web."], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Searched." }) } },
    ];
    const capture = captureOllama(script);
    await controller.admitTurn(
      {
        threadId: "thread",
        userMessageId: "u1",
        assistantMessageId: "a1",
        source: "typed",
        admission: "immediate",
        text: "Search the web for python programming language",
        attachmentIds: [],
      },
      (event) => events.push(event),
    ).completion;
    expect(capture.remaining()).toBe(0);
    const result = events.find((event) => event.type === "tool_result" && event.result.action === "web.search");
    expect(result).toBeDefined();
    if (result?.type !== "tool_result") throw new Error("missing web.search result");
    expect(result.result.status).toBe("success");
    const data = z.object({ results: z.array(organicResultSchema) }).parse(result.result.data);
    const urls = data.results.map((item) => item.url);
    for (const url of urls) expect(["http:", "https:"]).toContain(new URL(url).protocol);
    const evidence = JSON.stringify({
      runtime,
      status: result.result.status,
      summary: result.result.summary,
      resultUrls: urls.slice(0, 5),
      count: urls.length,
    });
    if (process.env.VERBO_WEB_LIVE_EVIDENCE) writeFileSync(process.env.VERBO_WEB_LIVE_EVIDENCE, evidence);
    expect(urls.length).toBeGreaterThan(0);
  }, 120_000);
});

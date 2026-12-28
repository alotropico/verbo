import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import type { ActionResult } from "../../shared/action-contract";
import { createServiceManager, type ServiceManager } from "../services/service-manager";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createScopeStore } from "../db/scopes";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { loadThreadHistory } from "../db/history";
import { createAssetStore } from "../files/asset-store";
import { registryForDatabase } from "../capabilities/catalog";
import { captureOllama, type CapturedRequest, type ScriptStep } from "../test-support/ollama-capture";
import { startPythonWebHost, pythonAvailable, type PythonWebHost } from "../test-support/web-host";
import { createWebClient, type WebClient } from "../web/client";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { createTurnDispatcher } from "./turn-dispatcher";
import { runWorkflowTurn } from "./workflow-runner";
import { commandResultFindings, groundedFallback, searchRecordReply, validateGroundedReply, validatePresentation, verifiedWebUrls } from "./workflow-outcome";
import type { VerifiedOutcome } from "../../shared/workflows";

const state = vi.hoisted(() => ({
  manager: undefined as unknown as ServiceManager,
  client: undefined as unknown as WebClient,
  tokenPath: "",
  failures: [{ engine: "bing", error: "timeout" }],
  settings: { engines: ["duckduckgo", "wikipedia"], pageSize: 5, maxSnippetChars: 240, timeoutMs: 4000 },
}));
vi.mock("../services/service-host", () => ({ serviceManager: async () => state.manager }));
vi.mock("../web/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/client")>()),
  webClient: () => state.client,
}));
vi.mock("../web/settings-store", () => ({ loadWebSettings: () => state.settings }));
vi.mock("../web/token-path", () => ({ webTokenPath: () => state.tokenPath, readWebToken: () => null }));

import { productionWebBindingResolver } from "../web/compose";

const VERIFIED = "https://example.com/verified";
const ROWS = [
  { title: "Verified documentation", url: VERIFIED, snippet: "The documented fact.", engine: "duckduckgo" },
  { title: "Second source", url: "https://example.com/second", snippet: "More detail.", engine: "wikipedia" },
];

describe("verified web findings (R-03 unit)", () => {
  const webResult = (over: Partial<ActionResult> = {}): ActionResult => ({
    action: "web.search",
    status: "success",
    summary: "Found 2 web search results.",
    receiptId: "receipt-one",
    data: { query: "docs", results: ROWS, returnedCount: 2, totalCached: 7, hasMore: true, nextCursor: "cur_x", failures: [] },
    ...over,
  });

  it("presents verified journal metadata without adding a conclusion or trusting non-DOI links", () => {
    const record = {
      title: "Ocean dynamics", url: "https://doi.org/10.1234/ocean.1",
      snippet: "Crossref publication metadata only / 2025-12 / Ocean Science", engine: "crossref",
    };
    const result = webResult({ data: { results: [record], hasMore: false } });
    expect(searchRecordReply(result)).toContain("[Ocean dynamics](https://doi.org/10.1234/ocean.1) - 2025-12 / Ocean Science");
    expect(searchRecordReply({ ...result, status: "error" })).toBeUndefined();
    expect(searchRecordReply(webResult({ data: { results: [{ ...record, url: "https://example.org/x" }] } }))).toBeUndefined();
    expect(searchRecordReply(webResult())).toBeUndefined();
  });

  it("returns only verified public result links and rejects links embedded in snippets", () => {
    const source = { title: "Ocean [survey]", url: "https://example.com/report", snippet: "Six sites", engine: "bing" };
    const reply = (row: typeof source) => searchRecordReply(webResult({ data: { results: [row] } }), true);
    expect(reply(source)).toContain("(https://example.com/report)");
    expect(reply({ ...source, snippet: "Read https://unverified.example/now" })).toBeUndefined();
    expect(reply({ ...source, url: "javascript:alert(1)" })).toBeUndefined();
  });

  it("original probe: the verified source URL, snippet and counts reach the findings", () => {
    const findings = commandResultFindings({
      action: "web.search",
      status: "success",
      summary: "Found 1 web result.",
      receiptId: "receipt-one",
      data: {
        results: [
          { title: "Verified documentation", url: "https://example.com/verified", snippet: "The documented fact.", engine: "bing" },
        ],
        hasMore: false,
      },
    });
    expect(findings.join("\n")).toContain("https://example.com/verified");
    expect(findings.join("\n")).toContain("The documented fact.");
  });

  it("carries complete URLs, bounded snippets, honest cached counts, hasMore, engine failures and omissions", () => {
    const long = "x".repeat(400);
    const findings = commandResultFindings(
      webResult({
        status: "partial",
        data: {
          query: "docs",
          results: [{ title: "T", url: `https://example.com/${"p".repeat(480)}`, snippet: long, engine: "duckduckgo" }],
          returnedCount: 1,
          totalCached: 7,
          hasMore: true,
          failures: [
            { engine: "bing", error: "timeout" },
            { engine: "brave", error: "unsupported_category" },
          ],
          omittedResults: 2,
        },
      }),
    );
    const text = findings.join("\n");
    expect(text).toContain(`https://example.com/${"p".repeat(480)}`);
    expect(text).not.toContain("x".repeat(241));
    expect(text).toContain("7 cached for paging (the cache, not the number of pages on the Internet)");
    expect(text).toContain("more cached results are available");
    expect(text).toContain("Engines unavailable (results are partial): bing (timeout)");
    expect(text).not.toContain("unsupported_category");
    expect(text).toContain("2 further results were omitted");
    expect(findings.every((finding) => finding.length <= 2000)).toBe(true);
    expect(verifiedWebUrls(findings)).toEqual([`https://example.com/${"p".repeat(480)}`]);
    // web.next pages are projected the same way; failures carry only their summary.
    expect(commandResultFindings(webResult({ action: "web.next" })).join("\n")).toContain("https://example.com/second");
    expect(commandResultFindings(webResult({ status: "error", code: "web_upstream_failed" }))).toHaveLength(1);
    expect(findings.join("\n")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/u);
  });

  it("carries image dimensions and file facts into the findings without payloads", () => {
    const findings = commandResultFindings({
      action: "files.inspect_image",
      status: "success",
      summary: "Read metadata for 1 images.",
      detail: JSON.stringify({
        items: [{ path: "scope:/pixel.png", format: "png", width: 1, height: 1, bytes: 70, payload: "SECRET-BYTES" }],
      }),
      receiptId: "receipt-image",
    });
    const joined = findings.join(" ");
    expect(joined).toContain('"width":1');
    expect(joined).toContain("scope:/pixel.png");
    expect(joined).not.toContain("SECRET-BYTES");
  });

  it.each(["files.search", "files.next"])("carries verified content-search excerpts into synthesis for %s", (action) => {
    const result: ActionResult = {
      action,
      status: "success",
      summary: "Found 1 matching note.",
      detail: JSON.stringify({
        items: [
          {
            path: "garden:/Food/Places.md",
            type: "file",
            line: 7,
            snippet: "Restaurant Orchid is saved for dinner.",
            ignored: "NOT_EVIDENCE",
          },
          { path: "garden:/Work/Agenda.md", type: "file" },
        ],
      }),
    };
    const findings = commandResultFindings(result);
    expect(findings.join("\n")).toContain("Matched file excerpts (partial text):");
    expect(findings.join("\n")).toContain('"line":7');
    expect(findings.join("\n")).toContain("Restaurant Orchid");
    expect(findings.join("\n")).not.toContain("NOT_EVIDENCE");
    expect(commandResultFindings({ ...result, status: "error", summary: "Search failed." })).toEqual(["Search failed."]);
    const bounded = commandResultFindings({
      ...result,
      detail: JSON.stringify({ items: [{ path: "garden:/Long.md", type: "file", snippet: "x".repeat(5000) }] }),
    });
    expect(bounded.every((finding) => finding.length <= 2000)).toBe(true);
    expect(bounded.join("\n")).not.toContain("x".repeat(601));
  });

  it("carries the bounded text of a successful file read into the findings", () => {
    const findings = commandResultFindings({
      action: "files.read",
      status: "success",
      summary: "Read lines 1-1.",
      detail: JSON.stringify({
        path: "scope:/facts.md",
        startLine: 1,
        endLine: 1,
        truncated: false,
        text: "The secret word is marmalade.",
      }),
      receiptId: "receipt-read",
    });
    const joined = findings.join(String.fromCharCode(10));
    expect(joined).toContain("marmalade");
    expect(joined).toContain("scope:/facts.md");
    const long = commandResultFindings({
      action: "files.read",
      status: "success",
      summary: "r",
      detail: JSON.stringify({ path: "scope:/x", text: "z".repeat(5000), truncated: true }),
    });
    expect(long.join("").length).toBeLessThan(2000);
  });

  const outcome = (findings: string[]): VerifiedOutcome =>
    ({
      version: 1,
      executionId: "11111111-1111-4111-8111-111111111111",
      workflowId: "commander",
      status: "partial",
      requestMessageId: "m",
      findings,
      receiptIds: ["receipt-one"],
      uncertainReceiptIds: [],
      errors: [],
    }) as VerifiedOutcome;

  it("accepts a presentation citing at least one returned source; rejects missing and invented URLs", () => {
    const findings = commandResultFindings(webResult());
    const verified = outcome(findings);
    expect(validatePresentation(verified, { text: `Sources: ${VERIFIED} and https://example.com/second.` })).toBeDefined();
    expect(validatePresentation(verified, { text: `Only ${VERIFIED}.` })).toBeDefined();
    expect(
      validatePresentation(verified, { text: `${VERIFIED} https://example.com/second https://evil.example/invented` }),
    ).toBeUndefined(); // invented
    expect(validatePresentation(verified, { text: "Nothing cited." })).toBeUndefined();
  });

  it("validates sourced conversational replies and builds a truthful fallback", () => {
    const findings = commandResultFindings(
      webResult({
        status: "partial",
        data: {
          query: "docs",
          results: ROWS,
          failures: [{ engine: "bing", error: "timeout" }],
          returnedCount: 2,
          totalCached: 2,
          hasMore: false,
        },
      }),
    );
    expect(validateGroundedReply(`See ${VERIFIED}.`, findings)).toBeDefined();
    expect(validateGroundedReply("No sources at all.", findings)).toBeUndefined();
    expect(validateGroundedReply(`See ${VERIFIED} and https://invented.example/x`, findings)).toBeUndefined();
    expect(validateGroundedReply("A local answer.", ["Read the note."])).toBe("A local answer.");
    const fallback = groundedFallback(findings);
    expect(fallback).toContain(VERIFIED);
    expect(findings.join("\n")).toContain("results are partial");
    expect(fallback).toContain("could not verify a complete answer");
    expect(fallback).not.toContain("results are partial");
  });
});

describe.skipIf(!pythonAvailable)("verified sources reach the final published reply (R-03 Gate 6)", () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];
  let host: PythonWebHost | undefined;
  let spawned: PythonWebHost[] = [];

  beforeEach(() => {
    spawned = [];
    host = undefined;
    state.failures = [{ engine: "bing", error: "timeout" }];
    state.manager = createServiceManager({
      probeOllama: async () => ({ ok: true, version: "t" }),
      spawnOllama: () => ({ pid: 1, kill: () => undefined }),
      waitOllama: async () => true,
      ensureVoice: async () => ({ mode: "started", detail: "", pid: null, owned: false }),
      stopVoiceSpawned: () => undefined,
      stopVoiceVerified: async () => ({ ok: true, summary: "" }),
      ensureWeb: async () => {
        host = await startPythonWebHost({ results: ROWS, failures: state.failures });
        spawned.push(host);
        state.tokenPath = host.tokenPath;
        state.client = createWebClient({ baseUrl: host.baseUrl, token: host.token, getSettings: () => state.settings as never });
        process.env.VERBO_WEB_BASE_URL = host.baseUrl;
        return { mode: "started", detail: "Web search service started.", pid: host.port, owned: true };
      },
      stopWebSpawned: () => void spawned.forEach((entry) => void entry.stop()),
      stopWebVerified: async () => ({ ok: true, summary: "" }),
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
    const directory = mkdtempSync(join(tmpdir(), "verbo-grounded-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Grounded',1,1)").run();
    const registry = registryForDatabase(database);
    const assets = createAssetStore(database, join(directory, "assets"));
    const events: ChatEvent[] = [];
    const resolver = productionWebBindingResolver("app-path");
    const gate = createRequestGate();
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
    const finalText = (): string =>
      loadThreadHistory(database, "thread")
        .messages.filter((item) => item.message.role === "assistant")
        .map((item) =>
          Array.isArray(item.message.content)
            ? item.message.content.map((part: { text?: string }) => part.text ?? "").join("")
            : String(item.message.content),
        )
        .join("\n");
    return { run, events, finalText, database, directory };
  }

  const v2Web = (body: string): ScriptStep[] => [
    { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
    {
      expect: "commander",
      reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: "Verbo documentation" } } }] },
    },
    {
      expect: "commander",
      reply: { content: JSON.stringify({ findings: ["model-invented finding https://invented.example"], receiptIds: [] }) },
    },
    { expect: "conversational", reply: { content: JSON.stringify({ body }) } },
  ];

  it("v2 conversational web: the real runner publishes a reply citing a verified source", async () => {
    const fixture = setup();
    const requests = await fixture.run(
      "Search the web for what the Verbo docs say",
      v2Web(`According to ${VERIFIED}, the documented fact holds.`),
    );
    expect(requests.map((request) => request.label)).toEqual(["decision.routing", "commander", "commander", "conversational"]);
    // Synthesis is tool-free and received the verified source identities (and not the model-invented finding).
    const synthesis = requests[3]!;
    expect(synthesis.body.tools).toBeUndefined();
    const task = JSON.parse(synthesis.body.messages.at(-1)!.content) as { findings: string[] };
    expect(task.findings.join("\n")).toContain(VERIFIED);
    expect(task.findings.join("\n")).not.toContain("invented.example");
    expect(fixture.finalText()).toContain(`According to ${VERIFIED}`);
    expect(host!.calls()).toHaveLength(1);
    const execution = createWorkflowExecutionStore(fixture.database).list("thread")[0]!;
    expect(execution).toMatchObject({ workflowId: "conversational", definitionVersion: 2, status: "completed" });
  }, 120_000);

  it("v2 conversational web: an invented or missing source triggers the truthful verified fallback with partial status", async () => {
    const invented = setup();
    await invented.run("Search the web for what the Verbo docs say", v2Web(`See https://invented.example/fake for details.`));
    const text = invented.finalText();
    expect(text).toContain(VERIFIED);
    expect(text).not.toContain("invented.example");
    expect(text).not.toContain("results are partial");
    const omitted = setup();
    await omitted.run("Search the web for what the Verbo docs say", v2Web("The docs say it works, no link provided."));
    expect(omitted.finalText()).toContain(VERIFIED);
  }, 180_000);

  it("v2 direct conversation dispatches no lookup and starts no service", async () => {
    const fixture = setup();
    const requests = await fixture.run("Say hello", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Hello!" }) } },
    ]);
    expect(requests.map((request) => request.label)).toEqual(["decision.routing", "conversational"]);
    expect(host).toBeUndefined();
    expect(fixture.finalText()).toBe("Hello!");
  }, 90_000);

  it("validates direct Commander citations, rejects invented URLs and preserves fallback facts without another model call", async () => {
    const run = async (answer?: string): Promise<{ text: string; status: string | undefined; requests: CapturedRequest[] }> => {
      const fixture = setup();
      state.failures = answer === undefined ? [{ engine: "bing", error: "timeout" }] : [];
      const requests = await fixture.run("Search the web for Verbo documentation", [
        { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
        {
          expect: "commander",
          reply: { toolCalls: [{ name: "search", arguments: { operation: "find", query: "Verbo documentation" } }] },
        },
        { expect: "commander", reply: { content: answer ?? "Unable to confirm." } },
      ]);
      return {
        text: fixture.finalText(),
        status: createWorkflowExecutionStore(fixture.database).list("thread")[0]?.outcome?.status,
        requests,
      };
    };
    const good = await run(`Found: ${VERIFIED} and https://example.com/second.`);
    expect(good.text).toBe(`Found: ${VERIFIED} and https://example.com/second.`);
    expect(good.status).toBe("completed");
    expect(good.requests.map((request) => request.label)).toEqual(["decision.routing", "commander", "commander"]);
    const dropped = await run(`Found: ${VERIFIED}.`);
    expect(dropped.text).toBe(`Found: ${VERIFIED}.`);
    expect(dropped.status).toBe("completed");
    expect(dropped.requests.map((request) => request.label)).toEqual(["decision.routing", "commander", "commander"]);
    const invented = await run(`Found: ${VERIFIED} https://example.com/second https://invented.example/x`);
    expect(invented.text).not.toContain("invented.example");
    const partial = await run();
    expect(partial.status).toBe("completed");
    expect(partial.requests.some((request) => request.label === "responder")).toBe(false);
    expect(partial.text).toContain(VERIFIED);
    expect(partial.text).toContain("https://example.com/second");
    expect(partial.text).not.toContain("Engines unavailable");
    expect(partial.text).not.toContain("results are partial");
  }, 240_000);

  it("local lookup uses real permissions: a granted path reads, an ungranted path is denied", async () => {
    const fixture = setup();
    writeFileSync(join(fixture.directory, "note.md"), "Local fact: the vault is blue.");
    const scopes = createScopeStore(fixture.database);
    expect(
      scopes.apply({
        removeIds: [],
        updates: [],
        additions: [{ alias: "docs", path: fixture.directory, read: true, write: false, defaultSave: false }],
      }).ok,
    ).toBe(true);
    await fixture.run("What does the local file say?", [
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "conversational" }) } },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "files.read", args: { path: "docs:/note.md" } } }] },
      },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "files.read", args: { path: "nowhere:/secret.md" } } }] },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Your note says the vault is blue." }) } },
    ]);
    const results = fixture.events.filter(
      (event): event is Extract<ChatEvent, { type: "tool_result" }> => event.type === "tool_result" && event.result.action === "files.read",
    );
    expect(results[0]!.result.status).toBe("success");
    expect(results[1]!.result.status).not.toBe("success");
    expect(host).toBeUndefined();
    expect(fixture.finalText()).toContain("blue");
  }, 180_000);
});

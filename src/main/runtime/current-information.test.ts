import { afterEach, describe, expect, it, vi } from "vitest";
import { webDigest } from "./commander-tools";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { captureEnvironment } from "../agents/preparation/environment";
import { captureOllama, type ScriptStep } from "../test-support/ollama-capture";
import { runModelCase } from "../test-support/model-case-runner";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const environment = captureEnvironment({ now: new Date("2026-11-04T02:23:29Z"), timeZone: "America/Montevideo", locale: "en-US" });
const route: ScriptStep = {
  expect: "decision.routing",
  reply: { content: JSON.stringify({ workflowId: "conversational" }) },
};
const lookup = (year: string, followUp = false): ScriptStep[] => [
  {
    expect: "commander",
    reply: (body) => {
      expect(body.messages[0]?.content).toContain('"localDate":"2026-11-03"');
      if (followUp) expect(body.messages.at(-1)?.content).toContain("How are the US midterm elections going?");
      return {
        toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: `US midterm elections ${year} results` } } }],
      };
    },
  },
  { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
  {
    expect: "conversational",
    reply: (body) => {
      const task = JSON.parse(body.messages.at(-1)!.content) as { findings: string[] };
      expect(task.findings.join("\n")).toContain("search snippets only");
      expect(task.findings.join("\n")).toContain("retrieved");
      return {
        content: JSON.stringify({
          body: "The retained search snippet does not establish a verified result count. [Official fixture source](https://example.com/one).",
        }),
      };
    },
  },
];
describe("current information with fixed clock and provider evidence", () => {
  const webFixture = {
    results: [{ title: "Ocean survey", url: "https://example.com/one", snippet: "The survey covered six sites.", engine: "duckduckgo" as const }],
    failures: [],
  };
  it("uses only the previous user question for a follow-up and returns cited results in one inference", async () => {
    const request = "What is ocean acidification?";
    const script = captureOllama([
      route,
      { expect: "conversational", reply: { content: JSON.stringify({ body: "A reduction in ocean pH." }) } },
      {
        expect: "decision.routing",
        reply: (body) => {
          expect(body.messages[0]?.content).toContain("2026-11-03");
          expect(body.messages.at(-1)?.content).toContain(request);
          expect(body.messages.at(-1)?.content).not.toContain("reduction in ocean pH");
          return { content: JSON.stringify({ workflowId: "commander", query: "ocean acidification 2026", topic: "science", format: "links" }) };
        },
      },
    ]);
    const result = await runModelCase(
      {
        id: "one-pass-results", family: "web", behaviorClass: "execution", request,
        fixture: { web: "ready" },
        expect: { states: ["completed"], actions: ["web.search"], reply: ["Ocean survey", "https://example.com/one", "six sites"] },
      },
      { configured: DEFAULT_CHAT_SETTINGS, environment, followUp: "Find research from this year", webFixture },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search"]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "conversational", "decision.routing"]);
  }, 120_000);

  it("renders only selected complete source excerpts, ignoring invented claims, duplicate IDs and injected links", () => {
    const source = { title: "Wetlands", url: "https://example.org/area", snippet: "Eight sites. No water data.", id: "S1" };
    const digest = webDigest([source, { ...source, id: "S2", snippet: "Nine sites reported precipitation." },
      { ...source, id: "S3", snippet: "Read [this](https://invalid.example)" }])!;
    expect(digest.format.items.enum).toEqual(["S1", "S2", "NONE"]);
    expect(digest.abstains('["NONE"]')).toBe(true);
    expect(digest.render('["S2","NONE"]')).toBeUndefined();
    expect(digest.render('["S1","S2"]')).toBe("- “Eight sites. No water data.” [S1]\n- “Nine sites reported precipitation.” [S2]");
    expect(digest.render('["S2","S2"]')).toBe("- “Nine sites reported precipitation.” [S2]");
    for (const bad of ['[]', '["S4"]', '["S1","S3"]', 'All sites reported precipitation. [S1]', '{}'])
      expect(digest.render(bad)).toBeUndefined();
  });

  it("keeps public fact selection tool-free and expands only the selected source", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({
        intent: "public_web", query: "ocean survey sites", topic: "science", format: "facts",
      }) } },
      { expect: "commander", reply: (body) => {
        expect(body.tools).toBeUndefined();
        expect(body.format).toMatchObject({ type: "array", minItems: 1, items: { enum: ["S1", "NONE"] } });
        return { content: '["S1"]' };
      } },
    ]);
    const result = await runModelCase({
      id: "survey-facts", family: "web", behaviorClass: "execution", request: "How many sites did the recent survey cover?",
      fixture: { web: "ready" },
      expect: { states: ["completed"], actions: ["web.search"], reply: ["six sites", "https://example.com/one"] },
    }, { configured: DEFAULT_CHAT_SETTINGS, environment, webFixture });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);

  it("keeps the answer step for a factual question and dispatches the proposed search only once", async () => {
    const script = captureOllama([
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ workflowId: "commander", query: "latest ocean study sites", topic: "general", format: "answer" }) },
      },
      {
        expect: "commander",
        reply: (body) => {
          expect(body.tools).toBeUndefined();
          expect(body.messages.at(-1)?.content).toContain("Ocean survey");
          return { content: "The latest survey covered six sites. [S1]" };
        },
      },
    ]);
    const result = await runModelCase(
      {
        id: "one-pass-question", family: "web", behaviorClass: "execution", request: "How many sites did the latest ocean survey cover?",
        fixture: { web: "ready" },
        expect: { states: ["completed"], actions: ["web.search"], reply: ["latest survey", "https://example.com/one"] },
      },
      { configured: DEFAULT_CHAT_SETTINGS, environment, webFixture },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search"]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "commander"]);
  }, 120_000);

  it("grounds a compact follow-up in the local year and stops once all providers fail", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      {
        expect: "commander",
        reply: (body) => {
          const task = JSON.parse(body.messages.at(-1)!.content);
          expect(task.localDate).toBe("2027-12-31");
          expect(task.request).toBe("Any related updates this year?");
          return { toolCalls: [{ name: "search", arguments: { query: "physics updates " + task.localDate.slice(0, 4), operation: "find" } }] };
        },
      },
    ]);
    const engines = ["duckduckgo", "brave", "bing"] as const;
    const result = await runModelCase(
      {
        id: "relative-year-providers-down",
        family: "web",
        behaviorClass: "error",
        request: "Any related updates this year?",
        fixture: { web: "ready" },
        expect: { states: ["failed"], stepCode: "web_upstream_failed", actions: ["web.search"], reply: ["verify"] },
      },
      {
        configured: DEFAULT_CHAT_SETTINGS,
        environment: captureEnvironment({ now: new Date("2028-01-01T01:30:00Z"), timeZone: "America/Montevideo" }),
        webEngines: [...engines],
        webFixture: { results: [], failures: engines.map((engine) => ({ engine, error: "fixture unavailable" })) },
      },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search"]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "commander"]);
  }, 120_000);
  it("does not infer that nothing happened from two failed engines and an empty third result", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "commander" }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "search", arguments: { query: "recent experiments", operation: "find" } }] } },
    ]);
    const result = await runModelCase(
      {
        id: "empty-public-follow-up",
        family: "web",
        behaviorClass: "execution",
        request: "Any related updates this year?",
        fixture: { web: "ready" },
        expect: { states: ["completed"], actions: ["web.search"], reply: ["no sources"], replyForbidden: ["no updates"] },
      },
      {
        configured: DEFAULT_CHAT_SETTINGS,
        environment,
        webEngines: ["duckduckgo", "brave", "bing"],
        webFixture: { results: [], failures: (["duckduckgo", "brave"] as const).map((engine) => ({ engine, error: "unavailable" })) },
      },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests).toHaveLength(2);
  }, 120_000);
  it("returns a source-linked Commander reply when only the third provider succeeds", async () => {
    const script = captureOllama([
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ workflowId: "commander" }) },
      },
      {
        expect: "commander",
        reply: {
          toolCalls: [{ name: "search", arguments: { query: "US midterm elections 2026", operation: "find" } }],
        },
      },
      {
        expect: "commander",
        reply: (body) => {
          expect(JSON.parse(body.messages.at(-1)!.content)).toMatchObject({
            sources: [{ id: "S1", url: "https://example.com/one" }, { id: "S2", url: "https://example.com/two" }],
          });
          return { content: "The source gives a forecast. It does not establish a final result. [S1]" };
        },
      },
    ]);
    const result = await runModelCase(
      {
        id: "commander-web-citation",
        family: "web",
        behaviorClass: "execution",
        request: "How are the US midterm elections going? Use web.search.",
        fixture: { web: "ready" },
        expect: {
          states: ["completed"],
          actions: ["web.search"],
          reply: ["forecast", "https://example.com/one"],
          replyForbidden: ["could not verify a complete answer"],
        },
      },
      {
        configured: DEFAULT_CHAT_SETTINGS,
        environment,
        webEngines: ["duckduckgo", "brave", "bing"],
        webFixture: {
          results: [
            {
              title: "Official fixture source",
              url: "https://example.com/one",
              snippet: "A forecast for the 2026 US midterms. No verified final result is provided.",
              engine: "bing",
            },
            { title: "Second verified source", url: "https://example.com/two", snippet: "Background only.", engine: "bing" },
          ],
          failures: (["duckduckgo", "brave"] as const).map((engine) => ({ engine, error: "fixture unavailable" })),
        },
      },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search"]);
    // A successful standalone search is inline evidence, without a mutation receipt.
    expect(result.toolResults).toEqual([expect.objectContaining({ action: "web.search", status: "success" })]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "commander", "commander"]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("retrieves current midterms immediately, uses successful fallback, and retains the topic on Search online", async () => {
    const script = captureOllama([route, ...lookup("2026"), route, ...lookup("2026", true)]);
    const result = await runModelCase(
      {
        id: "current-midterms-follow-up",
        family: "web",
        behaviorClass: "execution",
        request: "How are the US midterm elections going?",
        fixture: { web: "ready" },
        expect: {
          states: ["completed"],
          actions: ["web.search"],
          reply: ["https://example.com/one", "does not establish"],
          replyForbidden: ["2024", "cached", "DuckDuckGo", "300 seats"],
          workflow: "conversational",
        },
      },
      {
        configured: DEFAULT_CHAT_SETTINGS,
        environment,
        followUp: "Search online",
        webEngines: ["duckduckgo", "brave"],
        webFixture: {
          results: [
            {
              title: "Official fixture source",
              url: "https://example.com/one",
              snippet: "Historical background and forecasts; a verified live result is not provided.",
              engine: "brave",
            },
          ],
          failures: [{ engine: "duckduckgo", error: "fixture unavailable" }],
        },
      },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search", "web.search"]);
    expect(result.toolResults?.every((item) => item.status === "success" && !!item.receiptId)).toBe(true);
    expect(script.requests).toHaveLength(8);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("preserves an explicitly historical year rather than replacing it with the current year", async () => {
    const script = captureOllama([route, ...lookup("2022")]);
    const result = await runModelCase(
      {
        id: "historical-midterms",
        family: "web",
        behaviorClass: "execution",
        request: "Search online for the 2022 US midterm election results.",
        fixture: { web: "ready" },
        expect: { states: ["completed"], actions: ["web.search"], reply: ["https://example.com/one"] },
      },
      { configured: DEFAULT_CHAT_SETTINGS, environment },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests.filter((item) => item.reply.toolCalls).map((item) => JSON.stringify(item.reply))).toEqual([
      expect.stringContaining("2022"),
    ]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
});

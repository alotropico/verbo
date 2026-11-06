import { afterEach, describe, expect, it, vi } from "vitest";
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
  reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational", hints: { kind: "answer", target: "none" } }) },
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
  it("shares source-linked synthesis rules with a Commander reply after unified public retrieval", async () => {
    const script = captureOllama([
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", hints: { kind: "retrieve", target: "web" } }) },
      },
      {
        expect: "commander",
        reply: {
          toolCalls: [{ name: "capabilities.search", arguments: { query: "US midterm elections 2026", target: "web", operation: "find" } }],
        },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      {
        expect: "responder",
        reply: (body) => {
          expect(body.messages[0]?.content).toContain("at least one exact returned source URL");
          expect(body.messages[0]?.content).toContain("retrieved evidence does not establish verified results");
          return {
            content: JSON.stringify({
              text: "The returned snippet is a forecast, not a verified final result. [Official fixture source](https://example.com/one).",
            }),
          };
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
        webEngines: ["duckduckgo", "brave"],
        webFixture: {
          results: [
            {
              title: "Official fixture source",
              url: "https://example.com/one",
              snippet: "A forecast for the 2026 US midterms. No verified final result is provided.",
              engine: "brave",
            },
            { title: "Second verified source", url: "https://example.com/two", snippet: "Background only.", engine: "brave" },
          ],
          failures: [{ engine: "duckduckgo", error: "fixture unavailable" }],
        },
      },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["web.search"]);
    expect(result.toolResults?.[0]?.receiptId).toBeTruthy();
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

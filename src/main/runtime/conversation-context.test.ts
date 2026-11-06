import { describe, expect, it } from "vitest";
import { buildTurnContext, compactToolResult, wireOverheadTokens, contextTokens, type ContextMessage } from "./context-builder";
import { toOllamaMessages } from "./ollama-wire";

describe("history-aware reference assembly", () => {
  it("preserves searchable URLs and omission counts when web results must be compacted", () => {
    const payload = {
      action: "web.search",
      status: "success",
      summary: "Found sources.",
      data: {
        retrievedAt: "2026-11-05T20:00:00Z",
        results: Array.from({ length: 8 }, (_, i) => ({
          url: `https://example.org/${i}`,
          title: `Source ${i}`,
          snippet: "evidence ".repeat(100),
        })),
      },
    };
    const compacted = JSON.parse(compactToolResult(JSON.stringify(payload)));
    expect(compacted.data.results.map((row: { url: string }) => row.url)).toEqual(
      Array.from({ length: 5 }, (_, i) => `https://example.org/${i}`),
    );
    expect(compacted.data.resultsOmitted).toBe(3);
    expect(compacted.data.retrievedAt).toBe(payload.data.retrievedAt);
    const built = buildTurnContext({
      history: [{ role: "user", content: "old history ".repeat(2000) }],
      userText: "Read the returned sources",
      instructions: "Use verified URLs",
      numCtx: 1024,
      toolEvents: [{ role: "tool", toolName: "actions.invoke", content: JSON.stringify(compacted) }],
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.removedCount).toBeGreaterThan(0);
      expect(built.messages.find((message) => message.role === "tool")?.content).toContain("https://example.org/0");
    }
  });
  const history: ContextMessage[] = [
    { messageId: "old", role: "user", content: "x".repeat(1000) },
    { messageId: "one", role: "user", content: "identical text" },
    { messageId: "two", role: "assistant", content: "identical text" },
  ];
  const refs = history.map((message) => ({
    messageId: message.messageId,
    excerpt: message.content.slice(0, 20),
  }));
  const renderUserText = (kept: readonly ContextMessage[]): string =>
    JSON.stringify({
      request: "current request",
      attachments: ["attachment"],
      explicitReferences: ["identical text"],
      contentRefs: refs.filter((ref) => !kept.some((message) => message.messageId === ref.messageId)),
    });

  it.each([8192, 460, 300])("deduplicates by final history identity with a %i context", (numCtx) => {
    const built = buildTurnContext({
      history,
      renderUserText,
      userText: "",
      instructions: "reply",
      numCtx,
      toolEvents: [],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const retained = built.messages.slice(1, -1);
    const request = JSON.parse(built.messages.at(-1)!.content);
    for (const ref of refs)
      expect(request.contentRefs.some((item: typeof ref) => item.messageId === ref.messageId)).toBe(
        !retained.some((message) => message.messageId === ref.messageId),
      );
    expect(retained.filter((message) => message.content === "identical text")).toHaveLength(2);
    expect(request.attachments).toEqual(["attachment"]);
    expect(request.explicitReferences).toEqual(["identical text"]);
    expect(request.request).toBe("current request");
    expect(JSON.stringify(toOllamaMessages(built.messages))).not.toContain('"messageId":"one"');
    expect(built.removedCount).toBe(numCtx === 300 ? 1 : 0);
  });

  it("keeps specialized excerpts with empty history", () => {
    const built = buildTurnContext({
      history: [],
      renderUserText,
      userText: "",
      instructions: "write",
      numCtx: 8192,
      toolEvents: [],
    });
    expect(built.ok).toBe(true);
    if (built.ok) expect(JSON.parse(built.messages.at(-1)!.content).contentRefs).toEqual(refs);
  });

  it("accounts for the actual wire tool schemas, not a constant, when tools is enabled", () => {
    const allowance = Math.floor(8192 * 0.75);
    const toolTokens = wireOverheadTokens({ tools: true });
    // The real permanent tool schemas are far smaller than the former 1730-token constant.
    expect(toolTokens).toBeGreaterThan(100);
    expect(toolTokens).toBeLessThan(1000);
    const fixed = contextTokens([
      { role: "system", content: "reply" },
      { role: "user", content: "" },
    ]);
    const chars = (tokens: number): number => Math.max(0, tokens) * 4;
    const make = (user: number, tools: boolean): ReturnType<typeof buildTurnContext> =>
      buildTurnContext({
        history: [],
        userText: "x".repeat(chars(user)),
        instructions: "reply",
        numCtx: 8192,
        toolEvents: [],
        tools,
      });
    // Fits exactly when messages + actual schemas stay within the 75% allowance (review probe shape).
    const fitting = allowance - toolTokens - fixed - 2;
    expect(make(fitting, true).ok).toBe(true);
    // The same text with no tools has the room the tools would have used; one more token tips tools over.
    const tipping = allowance - toolTokens - fixed + 8;
    expect(make(tipping, false).ok).toBe(true);
    const over = make(tipping, true);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toBe("capacity");
    // The old constant would have rejected a request that actually fits.
    expect(make(allowance - 1730 - fixed + 200, true).ok).toBe(true);
    const manifest = make(10, true).manifest;
    expect(manifest.budgetTokens).toBe(allowance);
    expect(manifest.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(manifest.totalEstimatedTokens);
    expect(manifest.sections.find((section) => section.id === "wire")?.bytes).toBeGreaterThan(0);
    expect(manifest.totalEstimatedTokens).toBe(manifest.mandatoryTokens);
  });

  it("counts the structured output format as wire overhead only when it is sent", () => {
    const allowance = Math.floor(8192 * 0.75);
    const format = { type: "object", properties: { body: { type: "string", description: "y".repeat(6000) } } };
    const formatTokens = wireOverheadTokens({ format });
    expect(formatTokens).toBeGreaterThan(1400);
    const fixed = contextTokens([
      { role: "system", content: "reply" },
      { role: "user", content: "" },
    ]);
    const userText = "x".repeat((allowance - fixed - 400) * 4);
    const base = { history: [], userText, instructions: "reply", numCtx: 8192, toolEvents: [] };
    expect(buildTurnContext(base).ok).toBe(true);
    expect(buildTurnContext({ ...base, format }).ok).toBe(false);
    expect(buildTurnContext({ ...base, format: { type: "object" } }).ok).toBe(true);
  });

  it("fails with capacity error when mandatory instructions exceed context budget", () => {
    const oversized = buildTurnContext({
      history: [],
      userText: "hello",
      instructions: "x".repeat(30000), // ~7500 tokens > 6144 budget
      numCtx: 8192,
      toolEvents: [],
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.code).toBe("capacity");
    }
  });
});

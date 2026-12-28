import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { createTurnBudget, invokeAgent } from "../agents/invoke";
import { prepareInvocation } from "../agents/preparation";
import { createRequestGate } from "../runtime/request-gate";
import { captureOllama } from "../test-support/ollama-capture";
import { createRegistry } from "../test-support/registry";
import { GrokFallback, GrokRecoveryError } from "./grok-fallback";
import { implementationIssue, requiredAccess, sectionIssue } from "./resolution";

afterEach(() => vi.unstubAllGlobals());
const chunks = (data: object) => [{ done: true, message: { content: JSON.stringify(data) } }];
const remote = (content: object) => vi.fn(async (_prompt: string) => ({ text: JSON.stringify({ compatible: true, content }), prompt: 9, generated: 4 }));
const offline = { intent: "explain_or_advise", style: "conversation" };
const lookup = { intent: "note_lookup", query: "windmills" };
const request = "Check my notebook for windmills.";
const needsRead = { need: "read_private_state", quote: "Check my notebook" };
function options(generate: ReturnType<typeof remote>, enabled = true) {
  return {
    configured: DEFAULT_CHAT_SETTINGS, context: { actor: "model" as const, threadId: "recovery" },
    gate: createRequestGate(), registry: createRegistry([]),
    budget: createTurnBudget({ signal: new AbortController().signal, grokFallback: new GrokFallback(() => enabled, generate) }),
  };
}
function route(generate: ReturnType<typeof remote>, replies: object[], enabled = true) {
  const capture = captureOllama(replies.map((reply) => ({
    expect: "decision.routing" as const, reply: { content: JSON.stringify(reply) },
  })));
  const input = options(generate, enabled);
  const prepared = prepareInvocation({ purpose: "routing", request, pending: [], queuedInterruption: false });
  return { capture, budget: input.budget, result: invokeAgent({ ...input, prepared }) };
}
describe("evidence-based fallback", () => {
  it("accepts a grounded correction locally and charges the two extra generations", async () => {
    const generate = remote(lookup);
    const { result, capture, budget } = route(generate, [offline, needsRead, lookup]);
    expect((await result).output).toMatchObject(lookup);
    expect(budget.snapshot().inferences).toBe(3);
    expect(capture.requests[1]!.body.tools).toBeUndefined();
    expect(capture.requests[2]!.body.messages[0]!.content).toContain("Correction:");
    expect(generate).not.toHaveBeenCalled();
  });
  it("recovers a repeated offline misroute in the original role", async () => {
    const generate = remote(lookup);
    const { result, budget } = route(generate, [offline, needsRead, offline]);
    expect((await result).output).toMatchObject(lookup);
    expect(budget.snapshot()).toMatchObject({ inferences: 4, tools: 0 });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![0]).toContain("route_conflict");
    expect(generate.mock.calls[0]![0]).not.toContain("read_private_state");
  });
  it.each([false, true])("does not escalate a valid explanation, enabled=%s", async (enabled) => {
    const generate = remote(lookup);
    const { result, capture } = route(generate, [offline, { need: "none", quote: "" }], enabled);
    expect((await result).output).toMatchObject(offline);
    expect(capture.requests).toHaveLength(enabled ? 2 : 1);
    expect(generate).not.toHaveBeenCalled();
  });
  it("never sends an unsupported local opinion for remote review", async () => {
    expect(requiredAccess(request, chunks({ ...needsRead, quote: "invented quote" }))).toBe(false);
    expect(requiredAccess(request, chunks({ ...needsRead, quote: "" }))).toBe(false);
    expect(requiredAccess(request, [])).toBe(false);
    const generate = remote(lookup);
    const { result } = route(generate, [offline, { ...needsRead, quote: "invented quote" }]);
    expect((await result).output).toMatchObject(offline);
    expect(generate).not.toHaveBeenCalled();
  });
  it("accepts real ambiguity but retries an unnecessary clarification", async () => {
    const generate = remote(lookup);
    const clarify = { intent: "clarify" };
    expect((await route(generate, [clarify, { need: "none", quote: "" }]).result).output).toMatchObject(clarify);
    expect((await route(generate, [clarify, needsRead, lookup]).result).output).toMatchObject(lookup);
    expect(generate).not.toHaveBeenCalled();
  });
  it("does not review an already grounded route", async () => {
    const generate = remote(lookup);
    const { result, capture } = route(generate, [lookup]);
    expect((await result).output).toMatchObject(lookup);
    expect(capture.requests).toHaveLength(1);
    expect(generate).not.toHaveBeenCalled();
  });
  it("rejects the same ungrounded selection from either provider", async () => {
    const generate = remote(offline);
    await expect(route(generate, [offline, needsRead, offline]).result).rejects.toThrow(GrokRecoveryError);
    expect(generate).toHaveBeenCalledOnce();
  });
  it("corrects invented reminder content before it can be used as a note", async () => {
    const bad = { intent: "reminder", task: "invented_action" };
    const generate = remote(bad);
    const { result } = route(generate, [bad, { intent: "reminder", task: "Check my notebook for windmills" }]);
    expect((await result).output).toMatchObject({ workflowId: "reminder", task: "Check my notebook for windmills" });
    expect(generate).not.toHaveBeenCalled();
  });
  it("rejects extra headings in a section-only rewrite, but leaves ordinary drafts alone", async () => {
    const generate = remote({ body: "Short paragraph." });
    const model = vi.fn(async () => chunks({ body: "# Unexpected document\n\n## Summary" }));
    const draft = (sectionOnly: boolean) => invokeAgent({ ...options(generate), model,
      prepared: prepareInvocation({ purpose: "writer", sectionEdit: sectionOnly ? { text: "Original.", shorten: false } : undefined, value: { request: "Revise", source: "Original." } }) });
    expect((await draft(false)).output).toMatchObject({ body: expect.stringContaining("## Summary") });
    expect(generate).not.toHaveBeenCalled();
    expect((await draft(true)).output).toEqual({ body: "Short paragraph." });
    expect(model).toHaveBeenCalledTimes(3);
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![0]).not.toContain("Unexpected document");
    expect(sectionIssue("Prose about C# and #tags.")).toBeUndefined();
  });
  it("retries an unchanged section locally when the router missed the length constraint", async () => {
    const generate = remote({ body: "Remote." });
    const model = vi.fn().mockResolvedValueOnce(chunks({ body: "  Meet on\r\nMonday. " }))
      .mockResolvedValueOnce(chunks({ body: "Meet Monday." }));
    const source = "Meet on\nMonday.";
    const prepared = prepareInvocation({ purpose: "writer", sectionEdit: { text: source, shorten: false },
      value: { request: "Tighten the wording.", source } });
    const result = await invokeAgent({ ...options(generate), model, prepared });
    expect(result.output).toEqual({ body: "Meet Monday." });
    expect(model).toHaveBeenCalledTimes(2);
    expect(generate).not.toHaveBeenCalled();
  });
  it("checks the requested length and rejects document structure inside replacement prose", () => {
    const edit = { text: "A longer passage.", shorten: true };
    expect(sectionIssue("A shorter one.", edit)).toBeUndefined();
    expect(sectionIssue(edit.text, edit)).toBe("section_length");
    expect(sectionIssue("An even longer passage.", { ...edit, shorten: false })).toBeUndefined();
    for (const body of [" ", "Title\n====", "Prose\n## More", "<h3>Title</h3>", "~~~\ncode\n~~~"])
      expect(sectionIssue(body, edit)).toBe("section_scope");
  });
  it("checks the source reference against an opened declaration, not a search snippet", () => {
    const path = "app:/lib/pay.ts";
    const results: import("../../shared/action-contract").ActionResult[] = [
      { action: "files.search", status: "success" as const, summary: "Match", data: { items: [{ path, line: 82 }] } },
      { action: "files.read", status: "success" as const, summary: "Read", data: { path, startLine: 82, text: "function pay()" } },
    ];
    expect(implementationIssue("See lib/pay.ts:82", "app:/", results)).toBeUndefined();
    expect(implementationIssue("See lib/pay.ts:3", "app:/", results)).toBe("unsupported_source");
    expect(implementationIssue("See other.ts:82", "app:/", results)).toBe("unsupported_source");
    expect(implementationIssue("Insufficient evidence.", "app:/", results.slice(0, 1))).toBeUndefined();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { MODEL_CASES, type ModelCase } from "../acceptance/model-cases";
import { invokeAgent, createTurnBudget } from "../agents/invoke";
import { prepareInvocation } from "../agents/preparation";
import { createRegistry } from "../test-support/registry";
import { captureOllama, type ScriptedReply, type ScriptStep } from "../test-support/ollama-capture";
import { runModelCase } from "../test-support/model-case-runner";
import { createRequestGate } from "./request-gate";

afterEach(() => vi.unstubAllGlobals());

const route: ScriptStep = {
  expect: "decision.routing",
  reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", workflowVersion: 2 }) },
};
const invoke = (name: string, args: Record<string, unknown>): ScriptedReply => ({
  toolCalls: [{ name: "actions.invoke", arguments: { name, args } }],
});

describe("workflow completion and acceptance regressions (real controller and Alo)", () => {
  it("retains completed receipts and reports a provider decoder failure without replay or presentation inference", async () => {
    const script = captureOllama([route, { expect: "commander", reply: invoke("environment.platform", {}) }]);
    const scriptedFetch = globalThis.fetch;
    let generations = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      generations += 1;
      return generations === 3
        ? new Response('{"error":"XML syntax error on line 3: element <function> closed by </parameter>"}', { status: 500 })
        : scriptedFetch(url, init);
    });
    const result = await runModelCase({
      id: "provider-decode-after-read", family: "environment", behaviorClass: "error",
      request: "Report the platform.", fixture: {},
      expect: { states: ["failed"], stepCode: "model_tool_call_parse", actions: ["environment.platform"], workflow: "commander" },
    }, { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.passed).toBe(true);
    expect(result.actions).toEqual(["environment.platform"]);
    expect(result.stepResult).toMatchObject({ status: "failed", code: "model_tool_call_parse" });
    expect(result.finalText).toContain("could not decode a tool call");
    expect(result.finalText).not.toContain("XML syntax");
    expect(generations).toBe(3);
    expect(script.remaining()).toBe(0);
    expect(result.approvals).toBe(0);
  }, 120_000);

  it.each(
    [
      "Are there any other specific topics you would like to explore in Verbo documentation?",
      "Are there any specific sections of the Verbo documentation you would like me to focus on?",
      "Do you need more details on any specific page?",
    ].flatMap((text) => [false, true].map((requested) => ({ text, requested }))),
  )(
    "handles a prospective offer after a real read (explicitly requested: $requested; $text)",
    async ({ text, requested }) => {
      const question = {
        text,
        required: true,
        expected: { type: "boolean" },
        binding: "topics",
      };
      const script = captureOllama([
        route,
        { expect: "commander", reply: invoke("environment.platform", {}) },
        { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question }) } },
        {
          expect: "responder",
          reply: { content: JSON.stringify({ text: requested ? question.text : `${process.platform} ${process.arch}` }) },
        },
      ]);
      const result = await runModelCase(
        {
          id: requested ? "requested-topics-question" : "unrequested-topics-offer",
          family: "environment",
          behaviorClass: "discovery",
          request: requested ? "Report the platform, then ask me a required yes/no question about other topics." : "Report the platform.",
          fixture: {},
          expect: { states: [requested ? "awaiting_input" : "completed"], actions: ["environment.platform"], workflow: "commander" },
        },
        { configured: DEFAULT_CHAT_SETTINGS },
      );
      expect(script.remaining()).toBe(0);
      expect(result.passed).toBe(true);
      expect(result.executionStatus).toBe(requested ? "awaiting_input" : "completed");
      expect(result.actions).toEqual(["environment.platform"]);
      const report = JSON.parse(script.requests.at(-1)!.body.messages.at(-1)!.content) as { question?: string };
      expect(report.question).toBe(requested ? question.text : undefined);
      if (requested) expect(result.finalText).toContain(question.text);
      else expect(result.finalText).not.toContain(question.text);
      expect(result.approvals).toBe(0);
      expect(result.launches).toBe(0);
    },
    120_000,
  );

  it("keeps later work and a new required question after resuming a settled answer", async () => {
    const first = { text: "Should I copy the note next?", required: true, expected: { type: "boolean" }, binding: "copy" };
    const next = { text: "Should I finish the report?", required: true, expected: { type: "boolean" }, binding: "finish" };
    const script = captureOllama([
      route,
      { expect: "commander", reply: invoke("files.create", { path: "scope:/first.md", kind: "file", content: "Alpha" }) },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question: first }) } },
      {
        expect: "decision.routing",
        reply: (body) => {
          const pending = (JSON.parse(body.messages.at(-1)!.content) as { pending: { id: string; revision: number }[] }).pending[0]!;
          return { content: JSON.stringify({ kind: "resume", executionId: pending.id, expectedRevision: pending.revision, answer: true }) };
        },
      },
      {
        expect: "commander",
        reply: (body) => {
          const task = JSON.parse(body.messages.at(-1)!.content) as {
            answeredQuestion?: unknown;
            answers: { copy: boolean };
            completedReceipts: { action: string; preview?: string[] }[];
          };
          expect(task.answeredQuestion).toEqual({ text: first.text, binding: "copy" });
          expect(task.answers.copy).toBe(true);
          expect(task.completedReceipts.map((receipt) => receipt.action)).toContain("files.create");
          expect(task.completedReceipts.find((receipt) => receipt.action === "files.create")?.preview).toEqual(["Create scope:/first.md"]);
          return invoke("files.copy", { from: "scope:/first.md", to: "scope:/second.md" });
        },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question: next }) } },
    ]);
    const result = await runModelCase(
      {
        id: "continuation-remaining-work",
        family: "workflow",
        behaviorClass: "continuation",
        request:
          "Create first.md containing Alpha, ask whether to copy it, copy it to second.md after Yes, then ask whether to finish the report.",
        fixture: {},
        expect: {
          states: ["awaiting_input"],
          actions: ["files.create", "files.copy"],
          workflow: "commander",
          reply: [next.text],
          files: [
            { root: "scope", path: "first.md", content: "Alpha" },
            { root: "scope", path: "second.md", content: "Alpha" },
          ],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed, JSON.stringify(result)).toBe(true);
    expect(result.actions).toEqual(["files.create", "files.copy"]);
    expect(result.finalText).not.toContain(first.text);
    expect(script.remaining()).toBe(0);
    expect(script.requests).toHaveLength(6); // Receipt-confirmed writes retain questions without a Responder call.
    expect(JSON.parse(script.requests[1]!.body.messages.at(-1)!.content)).not.toHaveProperty("answeredQuestion");
  }, 120_000);

  it("ends a declined stored operation without another worker turn or a later batch effect", async () => {
    const script = captureOllama([
      route,
      {
        expect: "commander",
        reply: {
          toolCalls: [
            { name: "actions.invoke", arguments: { name: "files.trash", args: { path: "scope:/old-report.md" } } },
            {
              name: "actions.invoke",
              arguments: { name: "files.create", args: { path: "scope:/later.txt", kind: "file", content: "must not run" } },
            },
          ],
        },
      },
    ]);
    const modelCase = MODEL_CASES.find((item) => item.id === "files-trash-denied")!;
    const result = await runModelCase(
      {
        ...modelCase,
        expect: {
          ...modelCase.expect,
          forbiddenActions: ["files.create"],
          files: [...modelCase.expect.files!, { root: "scope", path: "later.txt", absent: true }],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed).toBe(true);
    expect(result.executionStatus).toBe("failed");
    expect(result.stepResult).toMatchObject({ status: "blocked", code: "operation_denied" });
    expect(result.approvals).toBe(1);
    expect(script.remaining()).toBe(0);
    expect(script.requests.map((request) => request.label)).toEqual(["decision.routing", "commander"]);
  }, 120_000);

  it("retains a stopped-service prerequisite in the final outcome without inventing an owner receipt", async () => {
    const script = captureOllama([route, { expect: "commander", reply: invoke("web.search", { query: "Verbo documentation" }) }]);
    const modelCase = MODEL_CASES.find((item) => item.id === "web-unavailable")!;
    const result = await runModelCase(
      { ...modelCase, expect: { ...modelCase.expect, states: ["failed"], stepCode: "web_stopped" } },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed).toBe(true);
    expect(result.stepResult).toMatchObject({ status: "blocked", code: "web_stopped" });
    expect(result.finalText).toContain("stopped");
    expect(result.finalText).not.toContain("No registered command has a verified receipt");
    expect(script.remaining()).toBe(0);
    expect(script.requests.map((request) => request.label)).toEqual(["decision.routing", "commander"]);
  }, 120_000);

  it("retains a necessary clarification after successful preliminary reads", async () => {
    const question = {
      text: "Which application should I open?",
      required: true,
      expected: { type: "text", maxLength: 200 },
      binding: "application",
    };
    const script = captureOllama([
      route,
      { expect: "commander", reply: invoke("environment.platform", {}) },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: question.text }) } },
    ]);
    const modelCase: ModelCase = {
      id: "required-clarification",
      family: "software",
      behaviorClass: "prerequisite",
      request: "Open my workspace in an application.",
      fixture: {},
      expect: { states: ["awaiting_input"], actions: ["environment.platform"], workflow: "commander" },
    };
    const result = await runModelCase(modelCase, { configured: DEFAULT_CHAT_SETTINGS });
    expect(script.remaining()).toBe(0);
    expect(result.actions).toContain("environment.platform");
    expect(result.executionStatus).toBe("awaiting_input");
    expect(result.passed).toBe(true);
    expect(result.launches).toBe(0);
  }, 120_000);

  it("does not pass an ordinary success case left awaiting input after its approved effect", async () => {
    const question = {
      text: "Which task should I perform next?",
      required: true,
      expected: { type: "text", maxLength: 200 },
      binding: "next",
    };
    captureOllama([
      route,
      {
        expect: "commander",
        reply: invoke("files.edit", { path: "scope:/draft.md", mode: "replace", find: "draft", replace: "final", expectedMatches: 1 }),
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: question.text }) } },
    ]);
    const result = await runModelCase(
      MODEL_CASES.find((candidate) => candidate.id === "files-edit-approval")!,
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.error).toBeUndefined();
    expect(result.approvals).toBe(1);
    expect(result.executionStatus).toBe("awaiting_input");
    expect(result.passed).toBe(false);
    expect(result.failures).toContain("execution ended awaiting_input, expected completed");
  }, 120_000);

  it("keeps an operation incomplete after an unrelated read and a discovery stall", async () => {
    const search: ScriptStep = {
      expect: "commander",
      reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "application" } }] },
    };
    const script = captureOllama([route, { expect: "commander", reply: invoke("environment.platform", {}) }, search, search, search]);
    const result = await runModelCase(
      {
        id: "stall-after-read",
        family: "software",
        behaviorClass: "error",
        request: "Open my workspace in an application.",
        fixture: {},
        expect: { states: ["failed"], actions: ["environment.platform"], workflow: "commander" },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(script.remaining(), JSON.stringify(result)).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.executionStatus).toBe("failed");
    expect(result.actions).toEqual(["environment.platform"]);
    expect(result.launches).toBe(0);
    expect(script.requests.some((request) => request.label === "commander.repair")).toBe(false);
    expect(script.requests.some((request) => request.label === "responder")).toBe(false);
    expect(result.finalText).toContain("The workflow stopped with an error.");
    expect(result.finalText).toContain("The same tool request was repeated without new work.");
  }, 120_000);

  it("publishes a readable incomplete answer when a conversational lookup fails after a successful search", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational" }) } },
      { expect: "commander", reply: invoke("files.search", { root: "scope:/", mode: "content", query: "restaurant" }) },
    ]);
    const scriptedFetch = globalThis.fetch;
    let requests = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      requests += 1;
      return requests === 3 ? new Response('{"error":"XML syntax error on line 1"}', { status: 500 }) : scriptedFetch(url, init);
    });
    const result = await runModelCase(
      {
        id: "natural-search-failure",
        family: "files",
        behaviorClass: "error",
        request: "Which restaurants are in my notes?",
        fixture: { scope: { "orchid.md": "Restaurant Orchid is saved for dinner.", "rose.md": "Restaurant Rose is saved for lunch." } },
        expect: {
          states: ["failed"],
          actions: ["files.search"],
          reply: ["2 matching results", "before I could finish the answer"],
          replyForbidden: ["Matched file excerpts", '"path"', '"snippet"', "Listed paths", "XML syntax"],
          workflow: "conversational",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed, JSON.stringify(result)).toBe(true);
    expect(script.remaining()).toBe(0);
    expect(script.requests.some((request) => request.label === "responder" || request.label === "conversational")).toBe(false);
  }, 120_000);

  it("recovers the search/category/search lookup trace and synthesizes verified command evidence", async () => {
    const search: ScriptStep = {
      expect: "commander",
      reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "restaurant" } }] },
    };
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational", workflowVersion: 2 }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "capabilities.list", arguments: {} }] } },
      search,
      ...["environment", "files", "obsidian", "memory", "projects"].map((category): ScriptStep => ({
        expect: "commander",
        reply: { toolCalls: [{ name: "capabilities.list", arguments: { category } }] },
      })),
      search,
      {
        expect: "commander",
        reply: (body) => {
          const retained = JSON.parse(body.messages.at(-1)!.content) as { action: string; code: string; summary: string };
          expect(retained.action).toBe("capabilities.search");
          expect(retained.code).toBe("duplicate_feedback");
          expect(retained.summary).toContain("No commands match restaurant.");
          return invoke("files.read", { path: "scope:/restaurants.md" });
        },
      },
      {
        expect: "commander",
        reply: { content: JSON.stringify({ findings: ["MODEL_FINDING_MUST_NOT_BE_EVIDENCE"], receiptIds: ["invented"] }) },
      },
      {
        expect: "conversational",
        reply: (body) => {
          const task = JSON.parse(body.messages.at(-1)!.content) as { findings: string[]; receiptIds: string[] };
          expect(task.findings.join("\n")).toContain("Restaurant Orchid");
          expect(task.findings.join("\n")).not.toContain("MODEL_FINDING_MUST_NOT_BE_EVIDENCE");
          expect(task.receiptIds).toHaveLength(1);
          expect(task.receiptIds).not.toContain("invented");
          return { content: JSON.stringify({ body: "Your saved note names Restaurant Orchid." }) };
        },
      },
    ]);
    const result = await runModelCase(
      {
        id: "local-discovery-recovery",
        family: "files",
        behaviorClass: "discovery",
        request: "What restaurant is named in my notes at scope:/restaurants.md?",
        fixture: { scope: { "restaurants.md": "The saved recommendation is Restaurant Orchid." } },
        expect: { states: ["completed"], actions: ["files.read"], reply: ["Restaurant Orchid"], workflow: "conversational" },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed, JSON.stringify(result)).toBe(true);
    expect(result.actions).toEqual(["files.read"]);
    expect(result.approvals).toBe(0);
    expect(script.remaining()).toBe(0);
    expect(script.requests.map((request) => request.label)).toEqual(script.requests.map((request) => request.expected));
    expect(script.requests.at(-1)!.body.tools).toBeUndefined();
  }, 120_000);

  it("passes an honest limitation to synthesis after discovery-only recovery", async () => {
    const search: ScriptStep = {
      expect: "commander",
      reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "restaurant" } }] },
    };
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational", workflowVersion: 2 }) } },
      search,
      { expect: "commander", reply: { toolCalls: [{ name: "capabilities.list", arguments: {} }] } },
      search,
      {
        expect: "commander",
        reply: { content: JSON.stringify({ findings: ["Restaurant Fabricated is recommended."], receiptIds: ["invented"] }) },
      },
      {
        expect: "conversational",
        reply: (body) => {
          const task = JSON.parse(body.messages.at(-1)!.content) as { findings: string[]; receiptIds: string[] };
          expect(task.findings.join("\n")).toContain("No file contents, saved facts or web information were verified.");
          expect(task.findings.join("\n")).not.toContain("Restaurant Fabricated");
          expect(task.receiptIds).toEqual([]);
          return { content: JSON.stringify({ body: "I could not verify a saved restaurant recommendation. Which note should I read?" }) };
        },
      },
    ]);
    const result = await runModelCase(
      {
        id: "discovery-only-lookup",
        family: "files",
        behaviorClass: "discovery",
        request: "Which restaurant is recommended in my notes?",
        fixture: {},
        expect: {
          states: ["completed"],
          reply: ["could not verify"],
          replyForbidden: ["Restaurant Fabricated"],
          workflow: "conversational",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.passed, JSON.stringify(result)).toBe(true);
    expect(result.actions).toEqual([]);
    expect(script.remaining()).toBe(0);
    expect(script.requests.some((request) => request.label === "commander.repair")).toBe(false);
  }, 120_000);

  it.each([true, false])(
    "searches restaurant content in the Obsidian vault (routing selected target: %s)",
    async (selected) => {
      const script = captureOllama([
        {
          expect: "decision.routing",
          reply: (body) => {
            const task = JSON.parse(body.messages.at(-1)!.content) as { vaultSelection: { count: number; soleVaultAlias: string } };
            expect(task.vaultSelection).toEqual({ count: 1, soleVaultAlias: "garden" });
            return {
              content: JSON.stringify({ kind: "new", workflowId: "conversational", ...(selected ? { targetHint: "garden" } : {}) }),
            };
          },
        },
        {
          expect: "commander",
          reply: (body) => {
            if (selected) {
              const task = JSON.parse(body.messages.at(-1)!.content) as { target: string };
              expect(task.target).toBe("garden:/");
              expect(body.messages[0]!.content).toContain("Selected source: Obsidian vault garden:/");
            }
            return { toolCalls: [{ name: "capabilities.search", arguments: { query: selected ? "files.search" : "files.scopes" } }] };
          },
        },
        ...(!selected
          ? ([
              { expect: "commander", reply: invoke("files.scopes", {}) },
              { expect: "commander", reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "files.search" } }] } },
            ] satisfies ScriptStep[])
          : []),
        {
          expect: "commander",
          reply: invoke("files.search", { root: "garden:/", mode: "content", query: "restaurant", extensions: ["md"] }),
        },
        {
          expect: "commander",
          reply: (body) => {
            const result = JSON.parse(body.messages.at(-1)!.content) as { status: string; detail: string };
            expect(result.status).toBe("success");
            expect(result.detail).toContain("Food/Places.md");
            expect(result.detail).not.toContain("Work/Agenda.md");
            return selected
              ? { content: JSON.stringify({ findings: [], receiptIds: [] }) }
              : invoke("files.read", { path: "garden:/Food/Places.md" });
          },
        },
        ...(!selected
          ? ([{ expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } }] satisfies ScriptStep[])
          : []),
        {
          expect: "conversational",
          reply: (body) => {
            const task = JSON.parse(body.messages.at(-1)!.content) as { findings: string[] };
            expect(task.findings.join("\n")).toContain("Restaurant Orchid");
            return { content: JSON.stringify({ body: "Your Obsidian vault mentions Restaurant Orchid in Food/Places.md." }) };
          },
        },
      ]);
      const result = await runModelCase(
        {
          id: "vault-restaurant-content",
          family: "obsidian",
          behaviorClass: "discovery",
          request: "Which restaurants are mentioned in my vault?",
          fixture: { vault: { "Food/Places.md": "Restaurant Orchid is saved for dinner.", "Work/Agenda.md": "Review project notes." } },
          expect: {
            states: ["completed"],
            actions: ["files.search", ...(selected ? [] : ["files.read"])],
            forbiddenActions: ["web.search", "obsidian.cli"],
            reply: ["Restaurant Orchid"],
            workflow: "conversational",
          },
        },
        { configured: DEFAULT_CHAT_SETTINGS },
      );
      expect(result.passed, JSON.stringify(result)).toBe(true);
      expect(result.actions).toEqual([...(selected ? [] : ["files.scopes"]), "files.search", ...(selected ? [] : ["files.read"])]);
      expect(result.approvals).toBe(0);
      expect(script.remaining()).toBe(0);
    },
    120_000,
  );

  it("charges one inference for one failed generation without changing sampling or resending", async () => {
    const bodies: { options: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as { options: Record<string, unknown> });
        return new Response('{"error":"XML syntax error on line 1"}', { status: 500 });
      }),
    );
    const budget = createTurnBudget({ signal: new AbortController().signal, maxInference: 2 });
    await expect(
      invokeAgent({
        prepared: prepareInvocation({ purpose: "writer", value: { request: "Write one word." } }),
        configured: DEFAULT_CHAT_SETTINGS,
        registry: createRegistry([]),
        context: { actor: "model", threadId: "sampling" },
        gate: createRequestGate(),
        budget,
      }),
    ).rejects.toThrow("XML syntax error");
    expect(bodies).toHaveLength(1);
    expect(budget.snapshot().inferences).toBe(1);
    expect(bodies[0]!.options.temperature).toBe(0.35);
    expect(bodies[0]!.options.seed).toBeUndefined();
  });
});

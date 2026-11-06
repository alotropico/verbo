import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { MODEL_CASES } from "../acceptance/model-cases";
import { captureOllama, type ScriptStep } from "./ollama-capture";
import { runModelCase } from "./model-case-runner";

const modelCase = (id: string): (typeof MODEL_CASES)[number] => MODEL_CASES.find((candidate) => candidate.id === id)!;
const invoke = (name: string, args: Record<string, unknown>): ScriptStep["reply"] => ({
  toolCalls: [{ name: "actions.invoke", arguments: { name, args } }],
});

afterEach(() => vi.unstubAllGlobals());

describe("model case runner evaluates real effects, not claims (scripted model, real path)", () => {
  it("records a required boolean question, same-execution continuation and owner read receipt", async () => {
    const question = { text: "Should I continue?", required: true, binding: "continue", expected: { type: "boolean" } };
    captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: invoke("files.read", { path: "scope:/facts.md" }) },
      { expect: "commander.repair", reply: { content: JSON.stringify({ findings: [], receiptIds: [], question }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "The secret word is marmalade. Should I continue?" }) } },
      {
        expect: "decision.routing",
        reply: (body) => {
          const task = JSON.parse(body.messages.findLast((message) => message.role === "user")!.content);
          return {
            content: JSON.stringify({
              kind: "resume",
              executionId: task.pending[0].id,
              expectedRevision: task.pending[0].revision,
              answer: true,
            }),
          };
        },
      },
      { expect: "commander.repair", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "The secret word is marmalade. The request is complete." }) } },
    ]);
    const result = await runModelCase(
      {
        id: "read-question-evidence",
        family: "workflow",
        behaviorClass: "continuation",
        request:
          "Use files.read to read scope:/facts.md and report its secret word, then ask me a required yes/no question about whether to continue. After I answer yes, finish the same request without reading the file again.",
        fixture: { scope: { "facts.md": "The secret word is marmalade." } },
        expect: { states: ["completed"], actions: ["files.read"], reply: ["marmalade"], workflow: "commander" },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures).toEqual([]);
    expect(result.continuation).toMatchObject({ question, sameExecution: true, originalRequestRetained: true });
    expect(result.actions).toEqual(["files.read"]);
    expect(result.toolResults).toContainEqual(
      expect.objectContaining({ action: "files.read", status: "success", receiptId: expect.any(String) }),
    );
  }, 120_000);

  it("restores the caller fetch after tracing a case so later cases cannot inherit its wrapper", async () => {
    mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
    const directory = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "verbo-model-trace-"));
    const trace = join(directory, "trace.jsonl");
    vi.stubEnv("VERBO_MODEL_TRACE", trace);
    captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: invoke("environment.platform", {}) },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: `This machine runs ${process.platform}.` }) } },
    ]);
    const originalFetch = globalThis.fetch;
    try {
      const result = await runModelCase(modelCase("env-platform"), { configured: DEFAULT_CHAT_SETTINGS });
      expect(result.passed).toBe(true);
      expect(readFileSync(trace, "utf8")).toContain('"case":"env-platform"');
      expect(globalThis.fetch).toBe(originalFetch);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
  it("passes a case whose actions, files and reply are all verified", async () => {
    captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: invoke("files.create", { path: "scope:/hello.txt", kind: "file", content: "Hello model" }) },
      { expect: "commander", reply: invoke("files.copy", { from: "scope:/hello.txt", to: "scope:/hello-copy.txt" }) },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Created and copied."], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Created hello.txt and copied it to hello-copy.txt." }) } },
    ]);
    const result = await runModelCase(modelCase("files-create-copy"), { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.actions).toEqual(["files.create", "files.copy"]);
    expect(result.workflow).toBe("commander");
  }, 180_000);

  it("fails a case when a claimed effect never happened (negative control)", async () => {
    captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: invoke("files.create", { path: "scope:/hello.txt", kind: "file", content: "Hello model" }) },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Created hello.txt and copied it."], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Done: copied to hello-copy.txt." }) } },
    ]);
    const result = await runModelCase(modelCase("files-create-copy"), { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.passed).toBe(false);
    expect(result.failures.join("|")).toContain("file missing: hello-copy.txt");
  }, 180_000);

  it("verifies zero effects before an approval and the approved effect after", async () => {
    captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      {
        expect: "commander",
        reply: invoke("files.edit", { path: "scope:/draft.md", mode: "replace", find: "draft", replace: "final", expectedMatches: 1 }),
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Edited draft.md."], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Replaced the word in draft.md." }) } },
    ]);
    const result = await runModelCase(modelCase("files-edit-approval"), { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.failures).toEqual([]);
    expect(result.approvals).toBe(1);
    expect(result.passed).toBe(true);
  }, 180_000);
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ModelCase } from "../acceptance/model-cases";
import { captureOllama, type OllamaBody, type ScriptStep } from "../test-support/ollama-capture";
import { runModelCase } from "../test-support/model-case-runner";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const taskOf = (body: OllamaBody): Record<string, unknown> =>
  JSON.parse(body.messages.findLast((message) => message.role === "user")!.content) as Record<string, unknown>;
const route: ScriptStep = {
  expect: "decision.routing",
  reply: { content: JSON.stringify({ kind: "new", workflowId: "obsidian", targetHint: "garden" }) },
};
const operation: ScriptStep = { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "write" }) } };
const write: ScriptStep = { expect: "writer", reply: { content: JSON.stringify({ body: "Update AGS" }) } };
const save: ScriptStep = {
  expect: "commander",
  reply: (body) => {
    const task = taskOf(body);
    expect(task.notePolicy).toMatchObject({ folder: "Inbox", templateId: "builtin:reminder-v1" });
    return {
      toolCalls: [
        {
          name: "actions.invoke",
          arguments: { name: "obsidian.create", args: { vault: "garden", path: task.path, contentRef: task.contentRef } },
        },
      ],
    };
  },
};
const reminder = (fixture: ModelCase["fixture"]): ModelCase => ({
  id: "configured-ags-reminder",
  family: "obsidian",
  behaviorClass: "mutation",
  request: "Create a note in my Obsidian to remember updating AGS.",
  fixture,
  expect: {
    states: ["completed"],
    actions: ["obsidian.create"],
    files: [{ root: "vault", path: "Inbox/update-ags.md", content: "# Update AGS\n\n- [ ] Update AGS\n" }],
    reply: ["garden:/Inbox/update-ags.md"],
    replyForbidden: ["Exact content", "characters", "deadline"],
    workflow: "obsidian",
  },
});
describe("notes follow-up through the controller and real owner", () => {
  it("never substitutes a saved/native folder for an explicit traversal path", async () => {
    const script = captureOllama([route, operation]);
    const result = await runModelCase(
      {
        id: "reject-explicit-note-traversal",
        family: "obsidian",
        behaviorClass: "error",
        request: "Create a note at ../escape.md in my Obsidian.",
        fixture: { vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } },
        expect: { states: ["failed"], forbiddenActions: ["obsidian.create"], reply: ["relative Markdown path", "no note was written"] },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("replays the observed live Writer output with a single templated task and one confirmed save", async () => {
    const script = captureOllama([
      route,
      operation,
      { expect: "writer", reply: { content: JSON.stringify({ body: "Remember updating AGS.\n\n- [ ] Update AGS" }) } },
      save,
    ]);
    const base = reminder({ vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } });
    const result = await runModelCase(
      {
        ...base,
        request: "Create a note called ags-reminder in my Obsidian to remember updating AGS.",
        expect: {
          ...base.expect,
          files: [{ root: "vault", path: "Inbox/ags-reminder.md", content: "# Remember updating AGS.\n\n- [ ] Update AGS\n" }],
          reply: ["garden:/Inbox/ags-reminder.md"],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("blocks an invalid explicit destination without asking a configuration question that cannot override it", async () => {
    const script = captureOllama([route, operation]);
    const result = await runModelCase(
      {
        id: "invalid-explicit-note-destination",
        family: "obsidian",
        behaviorClass: "error",
        request: "Create a note at Missing/ags.md in my Obsidian to remember updating AGS.",
        fixture: { vault: {} },
        expect: {
          states: ["failed"],
          forbiddenActions: ["obsidian.create"],
          files: [{ root: "vault", path: "Missing/ags.md", absent: true }],
          reply: ["Correct the explicit destination", "no note was written"],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it.each(["", " At exactly 3pm."])(
    "creates one configured reminder and confirms its navigable destination concisely%s",
    async (qualifier) => {
      const script = captureOllama([route, operation, write, save]);
      const scenario = reminder({ vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } });
      const result = await runModelCase({ ...scenario, request: scenario.request + qualifier }, { configured: DEFAULT_CHAT_SETTINGS });
      expect(result.failures, JSON.stringify(result)).toEqual([]);
      expect(result.actions).toEqual(["obsidian.create"]);
      expect(result.toolResults?.[0]?.receiptId).toBeTruthy();
      expect(result.finalText).toBe("Saved garden:/Inbox/update-ags.md.");
      expect(script.remaining()).toBe(0);
    },
    120_000,
  );
  it("asks before an unconfigured write, persists the raw folder answer and resumes without an early effect", async () => {
    const script = captureOllama([
      route,
      operation,
      { expect: "responder", reply: (body) => ({ content: JSON.stringify({ text: taskOf(body).question }) }) },
      {
        expect: "decision.routing",
        reply: (body) => {
          const task = taskOf(body),
            pending = (task.pending as { id: string; revision: number }[])[0]!;
          return {
            content: JSON.stringify({
              kind: "resume",
              executionId: pending.id,
              expectedRevision: pending.revision,
              answer: "MODEL_INVENTED_FOLDER",
            }),
          };
        },
      },
      write,
      save,
    ]);
    const result = await runModelCase(reminder({ vault: {} }), { configured: DEFAULT_CHAT_SETTINGS, followUp: "Inbox" });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.continuation).toMatchObject({ sameExecution: true, originalRequestRetained: true });
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("explains placement for the just-created note using saved policy without moving it", async () => {
    const script = captureOllama([
      route,
      operation,
      write,
      save,
      route,
      {
        expect: "commander",
        reply: (body) => {
          expect(body.messages[0]?.content).toContain("Read obsidian.policy");
          expect(JSON.stringify(taskOf(body))).toContain("obsidian.policy");
          return {
            toolCalls: [{ name: "actions.invoke", arguments: { name: "obsidian.policy", args: { vault: "garden", reminder: true } } }],
          };
        },
      },
      {
        expect: "commander",
        reply: {
          content: JSON.stringify({
            findings: ["New reminder notes go in garden:/Inbox/ with a title and unchecked task. Existing notes stay where they are."],
            receiptIds: [],
          }),
        },
      },
      {
        expect: "conversational",
        reply: {
          content: JSON.stringify({
            body: "Notes like that belong in garden:/Inbox/, with a title and unchecked task. The saved note remains there.",
          }),
        },
      },
    ]);
    const result = await runModelCase(
      {
        ...reminder({ vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } }),
        expect: {
          states: ["completed"],
          actions: ["obsidian.create", "obsidian.policy"],
          files: [{ root: "vault", path: "Inbox/update-ags.md", content: "# Update AGS\n\n- [ ] Update AGS\n" }],
          reply: ["Inbox"],
          forbiddenActions: ["obsidian.move", "obsidian.edit"],
          workflow: "conversational",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS, followUp: "Where should we save notes like that one?" },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
});

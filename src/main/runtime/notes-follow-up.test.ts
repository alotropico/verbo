import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS, inferenceRoles } from "../../shared/config";
import * as bridge from "../alo/client";
import type { ModelCase } from "../acceptance/model-cases";
import { captureOllama, type OllamaBody, type ScriptStep } from "../test-support/ollama-capture";
import { runModelCase } from "../test-support/model-case-runner";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const taskOf = (body: OllamaBody): Record<string, unknown> =>
  JSON.parse(body.messages.findLast((message) => message.role === "user")!.content) as Record<string, unknown>;
const route: ScriptStep = {
  expect: "decision.routing",
  reply: { content: JSON.stringify({ workflowId: "obsidian" }) },
};
const resume: ScriptStep = {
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
};
const operation: ScriptStep = { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "write" }) } };
const write: ScriptStep = { expect: "writer", reply: { content: JSON.stringify({ body: "Update AGS" }) } };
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
const declaredTypes = `version: 1
defaults:
  fields: { id: "{uuid}", type: "{type}", schema_version: 1 }
types:
  place:
    folder: contexts/places
    fields: { name: "{name}", privacy: personal }
    variants:
      restaurant:
        fields: { place_kind: restaurant }
  specimen:
    aliases: [lab sample]
    folder: Archive
    pattern: "{slug}/{slug}-record.md"
    create_folders: true
    fields: { caption: "{name}", inspected: false }
    body: "# {name}\\n\\n{note}"
  entry:
    choose_variant: true
    fields: { title: "{name}" }
    variants:
      green: { folder: Green }
      blue: { folder: Blue }
`;
const declarations = { "system/schemas/entities.yaml": declaredTypes };

describe("notes follow-up through the controller and real owner", () => {
  it("creates and lists an unfamiliar entity using one registry and no model", async () => {
    const owner = vi.spyOn(bridge, "aloCall");
    const script = captureOllama([]);
    const path = "Archive/beta-one/beta-one-record.md";
    const result = await runModelCase({
      id: "entity-inventory", family: "obsidian", behaviorClass: "mutation",
      request: "Create a specimen called Beta One in my vault",
      fixture: { vault: { ...declarations, "Archive/beta-one/extra.md": "Supporting text" } },
      expect: {
        states: ["completed"], workflow: "obsidian", actions: ["obsidian.create"],
        files: [{ root: "vault", path }], reply: ["1 matching entity", "Beta One", "garden:/" + path],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS, followUp: "List all lab samples in my vault" });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests).toEqual([]);
    expect(owner.mock.calls.flatMap(([call]) => call.method === "entities.resolve"
      ? [(call.args as { action: string }).action] : [])).toEqual(expect.arrayContaining(["create","list"]));
  }, 120_000);

  it("finds by alias and edits only the selected record while preserving frontmatter and line endings", async () => {
    const owner = vi.spyOn(bridge, "aloCall");
    const script = captureOllama([]);
    const path = "Archive/silver/silver-record.md";
    const original = '---\r\nid: "12345678-1234-4234-9234-123456789abc"\r\ntype: specimen\r\nschema_version: 1\r\ncaption: Silver\r\naliases: [Argent]\r\ninspected: true # preserve\r\n---\r\n\r\nExisting.\r\n';
    const result = await runModelCase({
      id: "entity-edit", family: "obsidian", behaviorClass: "mutation",
      request: "Find the lab sample Argent in my vault",
      fixture: { vault: { ...declarations, [path]: original, "Silver.md": "Unrelated" } },
      expect: {
        states: ["completed"], workflow: "obsidian", actions: ["obsidian.read", "obsidian.edit"],
        approval: { decision: "approve" },
        files: [
          { root: "vault", path, content: original + "\r\nKeep dry.\r\n" },
          { root: "vault", path: "Silver.md", content: "Unrelated" },
        ],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS, followUp: "Edit the specimen Silver in my vault: append Keep dry." });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.conversationText).toContain("Silver (garden:/" + path);
    expect(script.requests).toEqual([]);
    expect(owner.mock.calls.flatMap(([call]) => call.method === "entities.resolve"
      ? [(call.args as { action: string }).action] : [])).toEqual(expect.arrayContaining(["find","edit"]));
  }, 120_000);

  it("creates an unfamiliar type in missing declared subfolders through the owner", async () => {
    const script = captureOllama([]);
    const path = "Archive/beta-one/beta-one-record.md";
    let saved = "";
    const result = await runModelCase({
      id: "dynamic-entity", family: "obsidian", behaviorClass: "mutation",
      request: "Add Beta One as a lab sample to my Garden vault with a note: Keep dry.",
      fixture: { vault: declarations },
      expect: {
        states: ["completed"], workflow: "obsidian", actions: ["files.create"],
        files: [{ root: "vault", path }], reply: ["garden:/" + path],
      },
    }, {
      configured: DEFAULT_CHAT_SETTINGS,
      inspectTurn: (vault) => {
        if (existsSync(join(vault, path))) saved = readFileSync(join(vault, path), "utf8");
      },
    });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["files.create"]);
    expect(script.requests).toEqual([]);
    const [, metadata, body] = saved.split("---\n");
    expect(parse(metadata!)).toMatchObject({ type: "specimen", caption: "Beta One", inspected: false });
    expect(body?.trim()).toBe("# Beta One\n\nKeep dry.");
  }, 120_000);

  it("uses the user's variant choice, ignoring an invented routing answer", async () => {
    const script = captureOllama([resume]);
    const result = await runModelCase({
      id: "dynamic-variant", family: "obsidian", behaviorClass: "mutation",
      request: "Add Echo as an entry to my vault",
      fixture: { vault: { ...declarations, "Blue/other.md": "", "Green/other.md": "" } },
      expect: {
        states: ["completed"], actions: ["obsidian.create"], workflow: "obsidian",
        files: [{ root: "vault", path: "Blue/echo.md" }, { root: "vault", path: "Green/echo.md", absent: true }],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS, followUp: "blue" });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.remaining()).toBe(0);
    expect(result.conversationText).toContain("green, blue");
  }, 120_000);

  it("does not turn an undeclared type into an inbox note", async () => {
    const script = captureOllama([]);
    const result = await runModelCase({
      id: "unknown-entity", family: "obsidian", behaviorClass: "error",
      request: "Add X as a gadget to my vault with a note: Check later.",
      fixture: { vault: declarations },
      expect: {
        states: ["failed"], workflow: "obsidian", forbiddenActions: ["obsidian.create", "files.create"],
        stepCode: "entity_unresolved", reply: ["No note was written"],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests).toEqual([]);
  }, 120_000);


  it("creates a restaurant with the user's warning, bypassing the ordinary inbox and Writer", async () => {
    const script = captureOllama([]);
    const path = "contexts/places/pizzeria-quinta.md";
    let saved = "";
    const result = await runModelCase({
      id: "restaurant-warning", family: "obsidian", behaviorClass: "mutation",
      request: "add Pizzeria Quinta as a restaurant to mi vault with a note to not order from it again",
      fixture: { vault: {
        ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
        ...declarations,
        "contexts/places/existing.md": "Existing",
      } },
      expect: {
        states: ["completed"], actions: ["obsidian.create"], workflow: "obsidian",
        files: [{ root: "vault", path }, { root: "vault", path: "Inbox/pizzeria-quinta.md", absent: true }],
        reply: ["garden:/" + path],
      },
    }, {
      configured: DEFAULT_CHAT_SETTINGS,
      inspectTurn: (vault) => {
        if (existsSync(join(vault, path))) saved = readFileSync(join(vault, path), "utf8");
      },
    });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests).toEqual([]);
    expect(result.actions).toEqual(["obsidian.create"]);
    const [, metadata, body] = saved.split("---\n");
    expect(parse(metadata!)).toEqual({
      id: expect.stringMatching(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u),
      type: "place", schema_version: 1, name: "Pizzeria Quinta", place_kind: "restaurant", privacy: "personal",
    });
    expect(body?.trim()).toBe("**Do not order from Pizzeria Quinta again.**");
  }, 120_000);

  it("does not number or overwrite an existing restaurant on a repeat request", async () => {
    const script = captureOllama([]);
    const path = "contexts/places/cafe-sol.md";
    const result = await runModelCase({
      id: "restaurant-exists", family: "obsidian", behaviorClass: "error",
      request: "Add Café Sol as a restaurant to my Garden vault with a note: Good coffee.",
      fixture: { vault: { ...declarations, [path]: "Original" } },
      expect: {
        states: ["failed"], workflow: "obsidian", reply: ["already exists"],
        files: [
          { root: "vault", path, content: "Original" },
          { root: "vault", path: "contexts/places/cafe-sol (2).md", absent: true },
        ],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.requests).toEqual([]);
  }, 120_000);

  it("stops before saving a Writer permission refusal as a note", async () => {
    const body = "Cannot add restaurants or modify vault contents; I do not have permission to execute shell commands, PowerShell scripts, or JavaScript evaluations.";
    const script = captureOllama([route, operation, { expect: "writer", reply: { content: JSON.stringify({ body }) } }]);
    const result = await runModelCase({
      id: "refused-note", family: "obsidian", behaviorClass: "error",
      request: "Write a note about our favorite restaurants in my vault.",
      fixture: { vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } },
      expect: {
        states: ["failed"], workflow: "obsidian", forbiddenActions: ["obsidian.create"],
        reply: ["No note was changed"], stepCode: "note_draft_invalid",
      },
    }, { configured: { ...DEFAULT_CHAT_SETTINGS, grokFallback: false } });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);

  it.each([true, false])("bounds a named rewrite before approval with fallback off (valid=%s)", async (valid) => {
    const path = "Roadmap.md";
    const source = "# Roadmap\r\n\r\n## Timeline\r\n\r\nWe plan to ship in May.\r\n\r\n## Contacts\r\nTeam A.  \r\n";
    const replacement = valid ? "We aim to ship in May." : "# Roadmap\n\nNew plan.\n\n## Goals\nUnrequested.";
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ intent: "note_edit", title: "Roadmap", section: "Timeline", shorten: true }) } },
      { expect: "writer", reply: { content: JSON.stringify({ body: replacement }) } },
    ]);
    const result = await runModelCase({
      id: "named-edit-" + String(valid), family: "obsidian", behaviorClass: "mutation",
      request: 'Condense the Timeline section of my note "Roadmap".',
      fixture: { vault: { [path]: source } },
      expect: {
        states: valid ? ["completed"] : ["failed"],
        actions: valid ? ["obsidian.read", "obsidian.edit"] : ["obsidian.read"],
        ...(valid ? { approval: { decision: "approve" as const } } : { forbiddenActions: ["obsidian.edit"] }),
        files: [{ root: "vault", path, content: valid ? source.replace("We plan to ship in May.", replacement) : source }],
        workflow: "obsidian",
      },
    }, { configured: { ...DEFAULT_CHAT_SETTINGS, grokFallback: false } });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    const writer = script.requests[1]!.body;
    expect(taskOf(writer).source).toBe("We plan to ship in May.");
    expect(taskOf(writer).revisionGoal).toContain("about 5 words");
    expect(JSON.stringify(writer.messages)).not.toContain("Team A");
    expect(writer.messages[0]!.content).not.toContain("Return the full edited source");
  }, 120_000);
  it("saves literal text in the named vault's root without asking for a default folder", async () => {
    const script = captureOllama([]);
    const result = await runModelCase(
      {
        id: "explicit-vault-root",
        family: "obsidian",
        behaviorClass: "mutation",
        request: `Create a note called "verbo-command-test" in my Obsidian Garden vault's root. Its content should be "Testing note creation." Tell me the resulting path.`,
        fixture: { vault: {} },
        expect: {
          states: ["completed"],
          actions: ["obsidian.create"],
          files: [{ root: "vault", path: "verbo-command-test.md", content: "Testing note creation." }],
          reply: ["garden:/verbo-command-test.md"],
          workflow: "obsidian",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(script.requests).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("reads and replaces the just-created note using its revision and the literal follow-up body", async () => {
    const path = "verbo-second-test.md";
    const script = captureOllama([
      route,
      { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "edit" }) } },
      {
        expect: "commander",
        reply: (body) => {
          const task = taskOf(body);
          expect(task.commandCards).toEqual([expect.objectContaining({ id: "obsidian.read" })]);
          expect(JSON.stringify(task.contentRefs)).toContain(path);
          // Recorded live sequence: denied search, discovery, malformed read, then the exact read.
          return { toolCalls: [{ name: "capabilities.search", arguments: { query: "Lorem ipsum", target: "note", scope: "garden", operation: "find" } }] };
        },
      },
      { expect: "commander", reply: { toolCalls: [{ name: "capabilities.list", arguments: { category: "obsidian" } }] } },
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: {
        name: "obsidian.read", args: { vault: "garden", path: "/" },
      } }] } },
      {
        expect: "commander",
        reply: () => {
          return { toolCalls: [{ name: "actions.invoke", arguments: { name: "obsidian.read", args: { vault: "garden", path } } }] };
        },
      },
      {
        expect: "commander",
        reply: (body) => {
          const task = taskOf(body);
          expect(task.path).toBe(path);
          return { toolCalls: [{ name: "actions.invoke", arguments: {
            name: "obsidian.edit", args: { vault: "garden", path: task.path, revision: task.revision, contentRef: task.contentRef },
          } }] };
        },
      },
    ]);
    const result = await runModelCase({
      id: "literal-note-follow-up-edit",
      family: "obsidian",
      behaviorClass: "mutation",
      request: 'Create a note called "verbo-second-test" in my Obsidian Garden vault\'s root. Its content should be "Testing note creation."',
      fixture: { vault: {} },
      expect: {
        states: ["completed"], actions: ["obsidian.create", "obsidian.read", "obsidian.edit"], approval: { decision: "approve" },
        files: [{ root: "vault", path, content: "Lorem ipsum" }], workflow: "obsidian",
      },
    }, { configured: DEFAULT_CHAT_SETTINGS, followUp: 'Change the text to "Lorem ipsum"' });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.toolResults?.map(({ action, status }) => [action, status])).toEqual([
      ["obsidian.create", "success"], ["files.search", "denied"], ["obsidian.read", "error"], ["obsidian.read", "success"], ["obsidian.edit", "success"],
    ]);
    expect(result.finalText).toBe("Saved garden:/verbo-second-test.md.");
    expect(result.approvals).toBe(1);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("asks for a missing folder on an explicit literal creation without any model calls", async () => {
    const owner = vi.spyOn(bridge, "aloCall");
    const fetch = vi.fn().mockRejectedValue(new Error("Unexpected model request"));
    vi.stubGlobal("fetch", fetch);
    const result = await runModelCase(
      {
        id: "literal-note-folder",
        family: "obsidian",
        behaviorClass: "mutation",
        request: 'Create a note named "Launch" in my Obsidian Garden vault with the text "Ready."',
        fixture: { vault: {} },
        expect: {
          states: ["awaiting_input"],
          forbiddenActions: ["obsidian.create"],
          reply: ["Where should new notes in garden go?"],
          workflow: "obsidian",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(owner.mock.calls.map(([request]) => request.method)).toEqual(["routing.snapshot", "settings.note-policy.resolve"]);
  }, 120_000);
  it("resumes a placement question asked before the first step and writes the original literal exactly once", async () => {
    const script = captureOllama([resume]);
    const result = await runModelCase(
      {
        id: "literal-note-folder-resume",
        family: "obsidian",
        behaviorClass: "mutation",
        request: 'Create a note named "Launch" in my Obsidian Garden vault with the text "Ready."',
        fixture: { vault: {} },
        expect: {
          states: ["completed"],
          actions: ["obsidian.create"],
          files: [{ root: "vault", path: "Inbox/launch.md", content: "Ready." }],
          workflow: "obsidian",
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS, followUp: "Inbox" },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.continuation).toMatchObject({ sameExecution: true, originalRequestRetained: true });
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing"]);
  }, 120_000);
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
  it("saves a root reminder with routing as its only inference and no synchronous catalog processes", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "reminder", task: "Update AGS", folder: "root" }) } },
    ]);
    const sync = vi.spyOn(bridge, "aloCallSync");
    const owner = vi.spyOn(bridge, "aloCall");
    const base = reminder({ vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } });
    const result = await runModelCase(
      {
        ...base,
        request: "Save a note to remember updating AGS in the vault's root",
        expect: {
          ...base.expect,
          files: [
            { root: "vault", path: "update-ags.md", content: "# Update AGS\n\n- [ ] Update AGS\n" },
            { root: "vault", path: "Inbox/update-ags.md", absent: true },
          ],
          reply: ["garden:/update-ags.md"],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(result.toolResults?.[0]?.receiptId).toBeTruthy();
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing"]);
    expect(sync.mock.calls.map(([request]) => request.method)).not.toContain("catalog");
    expect(sync.mock.calls.map(([request]) => request.method)).not.toContain("settings.read");
    expect(owner.mock.calls.filter(([request]) => request.method === "catalog").map(([request]) => request.args))
      .toMatchObject([{ operation: "nodes" }, { operation: "admit" }, { operation: "normalize" }]);
    expect(owner.mock.calls.map(([request]) => request.method)).not.toContain("settings.read");
    expect(result.finalText).toBe("Saved garden:/update-ags.md.");
  }, 120_000);
  it("saves a repeated reminder under the first free name in one inference and one write", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "reminder", task: "Fix the first section" }) } },
    ]);
    const original = "Inbox/fix-the-first-section.md";
    const next = "Inbox/fix-the-first-section (2).md";
    const base = reminder({ vault: {
      ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
      [original]: "Existing note",
    } });
    const result = await runModelCase(
      {
        ...base,
        request: "Save a note to remember fixing the first section",
        expect: {
          ...base.expect,
          files: [
            { root: "vault", path: original, content: "Existing note" },
            { root: "vault", path: next, content: "# Fix the first section\n\n- [ ] Fix the first section\n" },
          ],
          reply: ["garden:/" + next],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(result.toolResults?.[0]?.receiptId).toBeTruthy();
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing"]);
    expect(result.finalText).toBe("Saved garden:/" + next + ".");
  }, 120_000);
  it("keeps an explicit Markdown path exact when it is occupied", async () => {
    const script = captureOllama([route, operation, write]);
    const result = await runModelCase(
      {
        id: "occupied-explicit-note-path",
        family: "obsidian",
        behaviorClass: "error",
        request: "Create a note at Inbox/plan.md in my Obsidian to remember updating AGS.",
        fixture: { vault: { "Inbox/plan.md": "Original" } },
        expect: {
          states: ["failed"],
          files: [
            { root: "vault", path: "Inbox/plan.md", content: "Original" },
            { root: "vault", path: "Inbox/plan (2).md", absent: true },
          ],
          reply: ["already exists"],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("rejects an invented destination even if that folder exists", async () => {
    const script = captureOllama([
      { expect: "decision.routing", reply: { content: JSON.stringify({ workflowId: "reminder", task: "Buy tea", folder: "Inbox" }) } },
    ]);
    const result = await runModelCase(
      {
        id: "invented-folder", family: "obsidian", behaviorClass: "error",
        request: "Save a reminder to buy tea.",
        fixture: { vault: {} },
        expect: {
          states: ["failed"], forbiddenActions: ["obsidian.create"], workflow: "obsidian",
          files: [{ root: "vault", path: "Inbox/buy-tea.md", absent: true }],
          reply: ["No note was written"],
        },
      },
      { configured: DEFAULT_CHAT_SETTINGS },
    );
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(script.remaining()).toBe(0);
    expect(result.actions).toEqual([]);
  }, 120_000);
  it("uses Writer for a reminder that also specifies the title and saves it once", async () => {
    const script = captureOllama([
      route,
      operation,
      { expect: "writer", reply: { content: JSON.stringify({ body: "# AGS Update Reminder\n\nUpdate AGS" }) } },
    ]);
    const base = reminder({ vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } });
    const result = await runModelCase({
      ...base,
      request: "Save a note to remember updating AGS in the vault's root. Use the title AGS Update Reminder.",
      expect: {
        ...base.expect,
        files: [
          { root: "vault", path: "ags-update-reminder.md", content: "# AGS Update Reminder\n\n- [ ] Update AGS\n" },
          { root: "vault", path: "Inbox/ags-update-reminder.md", absent: true },
        ],
        reply: ["garden:/ags-update-reminder.md"],
      },
    }, { configured: DEFAULT_CHAT_SETTINGS });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.toolResults).toEqual([expect.objectContaining({ action: "obsidian.create", status: "success", receiptId: expect.any(String) })]);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "decision.step", "writer"]);
    const writer = script.requests[2]!.body;
    expect(writer.think).toBe(false);
    expect(taskOf(writer)).not.toHaveProperty("notePolicy");
    expect(taskOf(writer)).not.toHaveProperty("target");
    expect(result.finalText).toBe("Saved garden:/ags-update-reminder.md.");
  }, 120_000);
  it("replays the observed live Writer output with a single templated task and one confirmed save", async () => {
    const script = captureOllama([
      route,
      operation,
      { expect: "writer", reply: { content: JSON.stringify({ body: "Remember updating AGS.\n\n- [ ] Update AGS" }) } },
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
      const script = captureOllama([route, operation, write]);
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
      resume,
      write,
    ]);
    const roles = inferenceRoles(DEFAULT_CHAT_SETTINGS);
    roles.decision!.think = true;
    const result = await runModelCase(reminder({ vault: {} }), { configured: { ...DEFAULT_CHAT_SETTINGS, roles }, followUp: "Inbox" });
    expect(result.failures, JSON.stringify(result)).toEqual([]);
    expect(result.conversationText).toMatch(/^Where should new notes in garden go\? Reply with a vault-relative folder, or \/ for root\./);
    expect(script.requests.map(({ label }) => label)).toEqual(["decision.routing", "decision.step", "decision.routing", "writer"]);
    expect(script.requests[1]?.body.think).toBe(false);
    expect(result.continuation).toMatchObject({ sameExecution: true, originalRequestRetained: true });
    expect(result.actions).toEqual(["obsidian.create"]);
    expect(script.remaining()).toBe(0);
  }, 120_000);
  it("explains placement for the just-created note using saved policy without moving it", async () => {
    const script = captureOllama([
      route,
      operation,
      write,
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

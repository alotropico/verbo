import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { routingOutputSchema } from "../agents/preparation/routing-output";
import { compactVaultEvidence, declarationSearch, initialObservation, noteBinding, supportingReads, summarizeInventory } from "./routed-commands";
import { commandPlan } from "./command-plan";
import { selectNoteSection } from "./note-creation";
import { createRequestGate } from "./request-gate";
import { createRegistry } from "../test-support/registry";
import { runTurn } from "./turn";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";

describe("semantic routing and host binding", () => {
  it.each(["environment.platform", "projects.list", "software.list", "ags.hosts"] as const)(
    "preserves the exact read-only action %s", (intent) => {
      expect(initialObservation({ intent })).toEqual({ name: intent, args: {} });
    },
  );

  it("reports platform data literally and only summarizes complete inventories", () => {
    const platform = { name: "environment.platform", args: {} };
    const result = { action: platform.name, status: "success" as const, summary: "Platform",
      data: { platform: "win32", release: "10.0.25100", arch: "arm64" } };
    expect(summarizeInventory(platform, [result])).toBe("Verbo is running on Windows (win32), architecture arm64. The system reports release 10.0.25100.");
    const projects = { name: "projects.list", args: {} };
    expect(summarizeInventory(projects, [{ ...result, action: projects.name,
      data: { projects: [], page: { total: 3, hasMore: true } } }])).toBeUndefined();
    const hosts = { name: "ags.hosts", args: {} };
    const list = { ...result, action: hosts.name, data: { hosts: [{ alias: "west" }], checkConfigured: true } };
    expect(summarizeInventory(hosts, [list], true)).toBeUndefined();
    const ok = { ...result, action: "ags.check", data: { host: "west", exitCode: 0, timedOut: false } };
    expect(summarizeInventory(hosts, [list, ok], true)).toContain("west");
    expect(summarizeInventory(hosts, [list, { ...ok, data: { ...ok.data, host: "east" } }], true)).toBeUndefined();
  });

  it("keeps tool authority and unrelated prior actions outside the classifier", () => {
    const schema = routingOutputSchema(false, true, false).outputSchema;
    expect(schema.safeParse({ intent: "public_web", query: "x", format: "answer", topic: "general" }).success).toBe(false);
    expect(schema.safeParse({ intent: "files", args: { path: "/anything" } }).success).toBe(false);
    expect(schema.safeParse({ intent: "note_edit", title: "Budget", vault: "private" }).success).toBe(false);
    expect(routingOutputSchema(true).outputSchema.safeParse({ intent: "note_create" }).success).toBe(false);
  });

  it("accepts only paths returned under the selected search root and bounds the number of reads", () => {
    const first = initialObservation({ intent: "note_lookup", query: "cycling gear" }, "field:/")!;
    const items = ["other:/a", "field:/../a", "field:/b", "field:/c", "field:/d", "field:/e"].map((path) => ({ path, type: "file" }));
    const result = { status: "success" as const, action: "files.search", summary: "Found", detail: JSON.stringify({ items }) };
    expect(supportingReads(first, result).map((r) => r.args.path)).toEqual(["field:/b", "field:/c", "field:/d"]);
    expect(supportingReads(first, { ...result, status: "denied" })).toEqual([]);
    expect(supportingReads(first, { ...result, detail: "{" })).toEqual([]);
  });

  it("probes filenames first and widens only empty, successful searches", () => {
    const probe = initialObservation({ intent: "note_lookup", query: "compare GIS 3 road surveys" }, "lab:/")!;
    expect(probe.args).toMatchObject({ mode: "filename", query: "GIS", maxDepth: 2 });
    const empty = { action: "files.search", status: "success" as const, summary: "None", data: { items: [] } };
    const deep = supportingReads(probe, empty)[0]!;
    expect(deep.args).not.toHaveProperty("maxDepth");
    expect(deep.args.mode).toBe("filename");
    const content = supportingReads(deep, empty)[0]!;
    expect(content.args.mode).toBe("content");
    expect(supportingReads(content, empty)).toEqual([]);
    expect(supportingReads(probe, { ...empty, status: "partial" })).toEqual([]);
    expect(initialObservation({ intent: "note_lookup", query: "Économie" }, "lab:/")?.args.query).toBe("Économie");
  });

  it("constructs bounded alternatives from module keywords, never raw expressions", () => {
    const probe = initialObservation({ intent: "code_lookup", query: "app accounts|receipts.* (.+)+ ACCOUNTS" }, "work:/app")!;
    expect(probe.args).toMatchObject({ regex: true, query: "accounts|receipts" });
    const schema = routingOutputSchema(false, true, false).outputSchema;
    expect(schema.parse({ intent: "files", query: "invoices" })).toEqual({ intent: "files", query: "invoices" });
    expect(schema.parse({ intent: "files" })).toEqual({ intent: "files" });
  });

  it.each([false, true])("authorizes further tool calls only after a scoped handoff (%s)", async (allow) => {
    const registry = createRegistry([]);
    let step = 0;
    const outcome = await runTurn({
      userText: "Find a definition", history: [], context: { actor: "model", threadId: "handoff" },
      numCtx: DEFAULT_CHAT_SETTINGS.numCtx, gate: createRequestGate(), registry,
      initialSearch: { id: "probe", name: "capabilities.list", arguments: {} },
      allowProjectTools: () => allow,
      model: async () => step++
        ? [{ done: true, message: { content: "No evidence." } }]
        : [{ done: true, message: { tool_calls: [{ function: { name: "capabilities.list", arguments: {} } }] } }],
    });
    expect(outcome.stop).toBe(allow ? "completed" : "failed");
    expect(outcome.results).toHaveLength(allow ? 2 : 1);
  });

  it("scopes code searches to verified source names and skips test doubles", () => {
    const probe = initialObservation({ intent: "code_lookup", query: "billing" }, "work:/app")!;
    const items = ["work:/app/billing.test.ts","work:/app2/billing.ts", "work:/app/src/billing.ts",
      "work:/app/src/billing[0].ts"].map((path) => ({ path, type: "file" }));
    const hits = { action: "files.search", status: "success" as const, summary: "Found", data: { items } };
    const narrowed = supportingReads(probe, hits);
    expect(narrowed).toHaveLength(1);
    const first = narrowed[0]!;
    expect(first.args).toMatchObject({ mode: "content", root: "work:/app/src/", glob: "billing.ts", maxDepth: 1 });
    const snippet = "export async function billingInvoice(order) {";
    expect(new RegExp(String(first.args.query), "iu").test(snippet)).toBe(true);
    const page = { items: [
      { type: "file", path: "work:/app/src/billing.ts", line: 3, snippet: "export function formatBill()" },
      ...items.map((hit) => ({ ...hit, snippet, line: 56 })),
    ] };
    expect(supportingReads(first, { ...hits, data: page })).toEqual([
      { name: "files.read", args: { path: "work:/app/src/billing.ts", startLine: 56, lineCount: 64 } },
    ]);
  });

  it("collapses redundant vault hits only for complete matching reads", () => {
    const hit = JSON.stringify({ matches: [{ path: "work:/ideas.md" }], more: false });
    const read = JSON.stringify({ path: "work:/ideas.md", text: "Project outline", partial: false });
    expect(compactVaultEvidence([hit, read], "work").map((item) => JSON.parse(item)))
      .toEqual([{ vault: "work", notes: [{ path: "ideas.md", text: "Project outline" }] }]);
    for (const facts of [[hit], [hit, read.replace("ideas", "plans")], [hit, read.replace("false", "true")],
      [hit.replace("false", "true"), read], [hit, "unavailable"]])
      expect(compactVaultEvidence(facts, "work")).toEqual(facts);
    expect(compactVaultEvidence([hit, read], "home")).toEqual([hit, read]);
  });

  it("looks up declarations instead of the first import and reads the exact matched line", () => {
    const search = declarationSearch("code:/app", "Where do we calculate postage? .* (.+)+")!;
    expect(search.args.groupBy).toBe("match");
    const pattern = new RegExp(String(search.args.query), "iu");
    expect(pattern.test("import { calculatePostage } from './price'")).toBe(false);
    expect(pattern.test("export async function calculatePostage(order) {")).toBe(true);
    expect(pattern.test("def postage_cost(order):")).toBe(true);
    expect(pattern.test("function unrelated()")).toBe(false);
    const hit = { type: "file", path: "code:/app/price.ts", line: 128, snippet: "function calculatePostage()" };
    const data = { items: [{ ...hit, path: "code:/private/price.ts" }, hit] };
    expect(supportingReads(search, { action: "files.search", status: "success", summary: "Results", data }))
      .toEqual([{ name: "files.read", args: { path: hit.path, startLine: 128, lineCount: 16 } }]);
    expect(declarationSearch("code:/", ".* (.+)+")).toBeUndefined();
    expect(String(declarationSearch("code:/", "significant ".repeat(100))?.args.query).length).toBeLessThanOrEqual(200);
  });

  it("reports a single confirmed declaration without trusting stale, incomplete or ambiguous hits", () => {
    const first = declarationSearch("work:/", "Which function calculates postage?")!;
    const hit = { path: "work:/rates.py", type: "file", line: 71, snippet: "def calculate_postage(order):" };
    const data = { items: [hit], page: { hasMore: false, totalKnown: 1 }, scan: { complete: true, warnings: [] } };
    const search = { action: first.name, status: "success" as const, summary: "Match", data };
    const read = { action: "files.read", status: "success" as const, summary: "Read",
      data: { path: hit.path, startLine: 71, text: hit.snippet + "\n    return 5" } };
    const reply = summarizeInventory(first, [search, read]);
    expect(reply).toContain("calculate_postage");
    expect(reply).toContain(hit.path);
    expect(reply).toContain("line 71");
    for (const changed of [{ startLine: 1 }, { path: "else:/rates.py" }, { text: "# " + hit.snippet }])
      expect(summarizeInventory(first, [search, { ...read, data: { ...read.data, ...changed } }])).toBeUndefined();
    for (const changed of [{ items: [hit, hit] }, { page: { hasMore: true } }, { scan: { complete: false } }])
      expect(summarizeInventory(first, [{ ...search, data: { ...data, ...changed } }, read])).toBeUndefined();
  });

  it("does not run health checks for a simple host inventory", () => {
    const result = { status: "success" as const, action: "ags.hosts", summary: "Found", detail: JSON.stringify({
      hosts: [{ alias: "lab" }], checkConfigured: true,
    }) };
    const first = initialObservation({ intent: "ags.hosts" })!;
    expect(supportingReads(first, result)).toEqual([]);
    expect(supportingReads(first, result, true)).toEqual([{ name: "ags.check", args: { host: "lab" } }]);
  });

  it("requires the user to supply a move destination and the source in the current or prior message", () => {
    const plan = { intent: "note_move" as const, title: "Weather", destination: "Reports" };
    expect(noteBinding(plan, "File it in Reports", "About Weather", "docs")?.args.to).toBe("Reports/Weather.md");
    expect(noteBinding(plan, "File it", "About Weather", "docs")).toBeUndefined();
    expect(noteBinding(plan, "File it in Reports", undefined, "docs")).toBeUndefined();
    expect(noteBinding({ ...plan, destination: "../Reports" }, "Move Weather into ../Reports", undefined, "docs")).toBeUndefined();
  });

  it("preserves all bytes outside a unique selected section", () => {
    const source = "# Record\r\n## Findings\r\n\r\nOriginal.  \r\n\r\n## Actions\r\nHold.  \r\n";
    const selection = selectNoteSection("Improve my findings", source);
    expect(selection.kind === "section" && selection.replace("New.")).toBe(source.replace("Original.", "New."));
    expect(selectNoteSection("Change findings and actions", source).kind).toBe("unresolved");
    expect(selectNoteSection("Change findings", source + "## Findings\r\nNext").kind).toBe("unresolved");
  });

  it("rejects invented paths, repeated outputs and unsupported remembered text", () => {
    const plan = commandPlan("create_files", "Write a.csv and b.csv", "share:/")!;
    const answer = (filenames: string[]) => plan.parse(JSON.stringify({ filenames, content: "id,count" }));
    expect(answer(["a.csv", "b.csv"])).toMatchObject({ calls: [{ name: "files.create" }, { name: "files.copy" }] });
    for (const names of [["a.csv", "c.csv"], ["a.csv", "a.csv"], ["../a.csv"]]) expect(answer(names)).toBeUndefined();
    expect(commandPlan("saved_preferences", "Remember I like tea")!.parse('{"operation":"save","text":"coffee"}')).toBeUndefined();
  });

  it("stops a dependent sequence if the first operation fails", async () => {
    const copy = vi.fn(() => ({ action: "files.copy", status: "success" as const, summary: "Copied" }));
    const create = vi.fn(() => ({ action: "files.create", status: "error" as const, summary: "Exists" }));
    const registry = createRegistry([create, copy].map((execute, i) => ({
      id: i ? "files.copy" : "files.create", args: z.looseObject({}), kind: "mutation" as const,
      approval: "none" as const, description: "Test", example: {}, execute,
    })));
    const normalizeAsync = vi.fn(async (name: string, args: Record<string, unknown>) => ({ name, args }));
    Object.assign(registry, { normalizeAsync });
    const outcome = await runTurn({
      userText: "Make a.csv and b.csv", history: [], context: { actor: "model", threadId: "route" },
      numCtx: DEFAULT_CHAT_SETTINGS.numCtx, gate: createRequestGate(), registry,
      plan: commandPlan("create_files", "Make a.csv and b.csv", "share:/"),
      resolveToolCall: (call) => ({ ...call, name: "actions.invoke" }),
      model: async () => [{ done: true, message: { content: '{"filenames":["a.csv","b.csv"],"content":"id,count"}' } }],
    });
    expect(outcome.results[0]?.status).toBe("error");
    expect(normalizeAsync).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vitest";
import { prepareInvocation } from "./prepare-invocation";
import type { CommanderPreparationRequest, PreparedPackage } from "./contracts";

describe("trusted command cards", () => {
  const commandCards: CommanderPreparationRequest["commandCards"] = [
    { id: "files.read", kind: "read", syntax: "files.read {path}" },
    { id: "files.search", kind: "read", syntax: "files.search {root,query}" },
    { id: "files.delete", kind: "mutation" },
    { id: "obsidian.cli", kind: "read" },
    { id: "files.unknown", kind: "read", code: "unknown" },
  ];
  const prepare = (options: Partial<CommanderPreparationRequest> = {}): PreparedPackage =>
    prepareInvocation({
      purpose: "commander",
      value: { request: "Read a file", commandCards: [{ id: "files.delete" }] },
      commandCards,
      ceiling: { modules: ["files", "obsidian"], actions: [] },
      ...options,
    });

  it("advertises only owner schemas admitted by both policy ceilings", () => {
    const args = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
    const prepared = prepare({
      attribution: { workflowId: "commander", definitionVersion: 2, stepId: "operate",
        executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb", stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349" },
      actionCeiling: ["files.read"],
      commandCards: [
        { id: "files.read", kind: "read", syntax: "{path}", args },
        { id: "files.rename", kind: "mutation", syntax: "{from,to}", args },
      ],
    });
    expect(prepared.catalogTools?.map(tool => tool.function)).toEqual([
      { name: "files.read", description: "files.read\nArgument forms (choose one): {path}", parameters: args },
    ]);
    expect(prepared.task).not.toHaveProperty("commandCards");
  });

  it("exposes only admitted registered reads and ignores task-supplied cards", () => {
    expect(prepare().task).toMatchObject({ commandCards: commandCards.slice(0, 2) });
    expect(prepare({ actionCeiling: ["files.read"] }).task).toMatchObject({ commandCards: commandCards.slice(0, 1) });
    expect(prepare({ capabilities: { mode: "replace", actions: ["files.search"] } }).task).toMatchObject({
      commandCards: [commandCards[1]],
    });
    expect(prepare({ ceiling: { modules: [], actions: [] } }).task).not.toHaveProperty("commandCards");
  });

  it("admits suggested content lookup only within the final action policy", () => {
    const suggestedLookup = { root: "vault:/", query: "vegetarian" };
    expect(prepare({ suggestedLookup }).task).toMatchObject({
      suggestedLookup: { name: "files.search", args: { ...suggestedLookup, mode: "content" } },
    });
    expect(prepare({ suggestedLookup, actionCeiling: ["files.read"] }).task).not.toHaveProperty("suggestedLookup");
  });
});

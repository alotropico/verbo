import { describe, expect, it } from "vitest";
import { ACTION_ALIASES, LOCAL_COMMANDS } from "@shared/local-commands";
import { commandSuggestions } from "./command-suggestions";

const catalogue = {
  nodes: [
    { id: "notes", aliases: ["vault"], description: "Notes" },
    { id: "notes.read", aliases: ["open"], description: "Read" },
  ],
  entries: [
    { id: "notes", kind: "category" },
    { id: "notes.read", kind: "read", description: "Read a note" },
    { id: "notes.approve", kind: "mutation" },
  ],
} as const;

describe("slash command suggestions", () => {
  const inserts = (text: string): string[] =>
    commandSuggestions(text, {
      entries: [...catalogue.entries],
      nodes: catalogue.nodes.map((node) => ({ ...node, aliases: [...node.aliases] })),
    }).map((item) => item.insert);

  it("offers the built-in commands before Alo responds", () => {
    expect(commandSuggestions("/", null).map((item) => item.command)).toEqual(LOCAL_COMMANDS.map((command) => "/" + command.name));
    expect(inserts("/HE")).toEqual(["/help"]);
    expect(inserts("/Rem")).toEqual(["/remember "]);
  });

  it("completes nested file shortcuts without inserting placeholders", () => {
    expect(inserts("/fil")).toContain("/files ");
    expect(inserts("/files ")).toEqual(ACTION_ALIASES.filter(({ alias }) => alias.startsWith("/files ")).map(({ alias }) => alias + " "));
    expect(inserts("/files  RE")).toEqual(["/files read "]);
  });

  it("matches nested aliases and offers only runnable IDs in either form", () => {
    expect(inserts("/action ")).toEqual(["/action notes.read "]);
    expect(inserts("/action vault.op")).toEqual(["/action notes.read "]);
    expect(inserts("/notes.")).toEqual(["/notes.read "]);
    expect(inserts("/vault.o")).toEqual(["/notes.read "]);
  });

  it.each([
    "",
    "hello /",
    " /",
    "//",
    "/unknown",
    "/help\n",
    "/files read /",
    "/remember me",
    "/notes.read {",
    "/action notes.read ",
    "/search commands",
  ])("leaves %j alone", (text) => {
    expect(inserts(text)).toEqual([]);
  });
});

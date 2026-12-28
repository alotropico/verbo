import type { CommandSettings } from "@shared/commands";
import { ACTION_ALIASES, LOCAL_COMMANDS } from "@shared/local-commands";

export type CommandSuggestion = {
  command: string;
  description: string;
  insert: string;
};

type Catalogue = Pick<CommandSettings, "entries" | "nodes">;

const local: CommandSuggestion[] = LOCAL_COMMANDS.map(({ name, blurb, syntax }) => ({
  command: "/" + name,
  description: blurb,
  insert: "/" + name + (syntax.includes(" ") ? " " : ""),
}));

// Match aliases one segment at a time, but always offer the canonical path.
function matchesPath(id: string, prefix: string, aliases: Map<string, string[]>): boolean {
  if (id.startsWith(prefix)) return true;
  const segments = id.split(".");
  return prefix.split(".").every((part, index, parts) => {
    const segment = segments[index];
    if (!segment) return false;
    const path = segments.slice(0, index + 1).join(".");
    const names = [segment, ...(aliases.get(path) ?? [])];
    return names.some((name) => (index === parts.length - 1 ? name.startsWith(part) : name === part));
  });
}

export function commandSuggestions(text: string, catalogue: Catalogue | null): CommandSuggestion[] {
  const match = /^\/([\w.-]*)(?:[ \t]+([\w.-]*))?$/u.exec(text.toLowerCase());
  if (!match) return [];
  const [, name, argument] = match;
  const nested = argument !== undefined;

  if (nested && name === "files") {
    const prefix = "/files " + argument;
    return ACTION_ALIASES.filter(({ alias }) => alias.startsWith(prefix)).map(({ alias, actionId }) => ({
      command: alias,
      description: catalogue?.entries.find((entry) => entry.id === actionId)?.description ?? actionId,
      insert: alias + " ",
    }));
  }
  if (nested && name !== "action") return [];

  const results = nested ? [] : local.filter(({ command }) => command.startsWith("/" + name));
  if (!catalogue) return results;
  const aliases = new Map(catalogue.nodes.map((node) => [node.id, node.aliases]));
  for (const entry of catalogue.entries) {
    const { id, kind } = entry;
    if (kind === "category" || id === "approve" || id.endsWith(".approve")) continue;
    if (!nested && !id.includes(".")) continue;
    if (!matchesPath(id, argument ?? name, aliases)) continue;
    const command = (nested ? "/action " : "/") + id;
    results.push({ command, description: entry.description ?? "JSON arguments", insert: command + " " });
  }
  return results;
}

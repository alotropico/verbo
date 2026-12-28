import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";
import type { CommanderPreparationRequest } from "../agents/preparation/contracts";
import type { ContextToolCall } from "./context-builder";
import { projectFile } from "./project-lookup";

const query = { type: "string" };

const SCOPED_SEARCH_TOOL = {
  type: "function" as const,
  function: {
    name: "search",
    description: "Search within the supplied target.",
    parameters: {
      type: "object",
      properties: {
        query,
        operation: {
          type: "string",
          enum: ["find", "enumerate"],
          description: "Find matching content or enumerate entities.",
        },
      },
      required: ["query", "operation"],
    },
  },
};

const PUBLIC_SEARCH_TOOL = {
  type: "function" as const,
  function: {
    name: "search",
    description: "Search the public web. Resolve relative dates from localDate and include the requested year in the query. Preserve explicit dates. Never include private files, vault contents, or other private data. Give a concise answer supported by snippets and cite their IDs like [S1]. Never infer dates from the query.",
    parameters: {
      type: "object",
      properties: {
        query,
        operation: { type: "string", enum: ["find"] },
        topic: {
          type: "string",
          enum: ["science", "general"],
          description: "Classify the subject. Use science for scientific topics and their developments, even in follow-ups. Otherwise general.",
        },
      },
      required: ["query", "operation", "topic"],
    },
  },
};

const CATALOG_TOOLS = [
  {
    name: "commands",
    description: "Find commands when the available tools cannot fulfill the request.",
    parameters: { type: "object", properties: { query }, required: ["query"] },
  },
  {
    name: "invoke",
    description: "Execute a registered command. Select its exact ID and arguments from the supplied command cards. Preserve the user’s qualified paths verbatim.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, args: { type: "object" } },
      required: ["name", "args"],
    },
  },
].map((definition) => ({ type: "function" as const, function: definition }));

/** Routing already selected the checkout and literal identifier for the first search. */
export const PROJECT_SYMBOL_SEARCH_TOOL = {
  type: "function" as const,
  function: {
    name: "search",
    description: "Find target.symbol in the selected project. Call with an empty object.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
};

export const COMMANDER_TOOLS = [SCOPED_SEARCH_TOOL, ...CATALOG_TOOLS];

export function commanderToolDefinitions(scope: CommanderScope | undefined, publicSearch: boolean) {
  if (scope?.projectCode) return [
    { type: "function" as const, function: {
      name: "search", description: "Find a literal identifier in this project. Omit path to search the whole project, or supply a file path to locate its matching line. Follow source links to the handler.",
      parameters: { type: "object", properties: { query, path: { type: "string" } }, required: ["query"] },
    } },
    { type: "function" as const, function: {
      name: "read", description: "Read around the matching line by default. Trace forwarding calls to their implementation before answering.",
      parameters: { type: "object", properties: { path: { type: "string" }, startLine: { type: "integer" } }, required: ["path"] },
    } },
  ];
  if (scope?.alias) return COMMANDER_TOOLS;
  return publicSearch ? [PUBLIC_SEARCH_TOOL, ...CATALOG_TOOLS] : CATALOG_TOOLS;
}

type CommanderScope = NonNullable<CommanderPreparationRequest["selectedScope"]>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Bind search to the host-selected destination and keep the normal registry path. */
export function resolveCommanderCall(
  call: ContextToolCall,
  scope?: CommanderScope,
  publicSearch = false,
  matches?: ReadonlyMap<string, number>,
): ContextToolCall | undefined {
  if (!isObject(call.arguments)) return;
  const { query, operation, name, args } = call.arguments;
  if (scope?.projectCode) {
    const { root, symbol } = scope.projectCode;
    if (call.name === "search" && typeof query === "string" && query.trim()) {
      // Content searches are literal. For a semantic query, start with one identifier
      // instead of searching the codebase for an entire natural-language sentence.
      const terms = query.trim().split(/\s+/u);
      const literal = symbol && query.includes(symbol) ? symbol :
        !symbol && !call.arguments.path && terms.length > 1 && terms.every((term) => /^[\p{L}\p{N}_$]+$/u.test(term))
          ? terms[0] : query.trim();
      const path = call.arguments.path;
      const reference = typeof path === "string" ? path.replaceAll("\\", "/") : path;
      const wholeProject = reference == null || reference === "" || reference === "." || reference === "./" ||
        reference === root || reference === root.replace(/\/?$/u, "/");
      const file = !wholeProject && typeof path === "string" ? projectFile(root, path) : undefined;
      if (!wholeProject && !file) return;
      const target = file ? {
        root: file.slice(0, file.lastIndexOf("/") + 1), glob: file.slice(file.lastIndexOf("/") + 1), maxDepth: 1,
      } : { root };
      return { ...call, name: "actions.invoke", arguments: { name: "files.search", args: { ...target, mode: "content", profile: "code", query: literal } } };
    }
    if (call.name !== "read" || typeof call.arguments.path !== "string") return;
    const path = projectFile(root, call.arguments.path);
    if (!path) return;
    const match = matches?.get(path);
    return { ...call, name: "actions.invoke", arguments: { name: "files.read", args: {
      path, startLine: call.arguments.startLine ?? Math.max(1, (match ?? 1) - 4), lineCount: 36,
    } } };
  }
  if (call.name === "invoke" && typeof name === "string" && isObject(args))
    return { ...call, name: "actions.invoke", arguments: { name, args } };
  if (typeof query !== "string" || !query.trim()) return;
  // @see [Verbo tool bridge](../alo/registry.ts) for the forwarded calls below.
  if (call.name === "commands")
    return { ...call, name: "capabilities.search", arguments: { query, target: "command", operation: "discover" } };
  if (call.name !== "search" || (operation !== "find" && operation !== "enumerate")) return;
  if (!scope?.alias) {
    if (!publicSearch || operation !== "find" || call.arguments.scope !== undefined ||
        (call.arguments.target !== undefined && call.arguments.target !== "web")) return;
    const research = call.arguments.topic === "science";
    return { ...call, name: "capabilities.search", arguments: { query, operation, target: "web", ...(research ? { research } : {}) } };
  }
  const target = scope.kind === "obsidian" ? "obsidian" : scope.kind === "projects" ? "project" : "file";
  return { ...call, name: "capabilities.search", arguments: { query, operation, target, scope: scope.alias } };
}

// A factual digest is extractive. The model ranks evidence but cannot
// manufacture text, move a qualifier to a different record or supply a URL.
export function webDigest(sources: readonly { id: string; title: string; snippet: string; url: string }[]) {
  const byId = new Map<string, string>();
  for (const { id, snippet, url } of sources) {
    if (byId.has(id) || !/^S[1-9]\d*$/u.test(id) || !/^https?:\/\//iu.test(url)) continue;
    const text = snippet.replace(/\s+/gu, " ").trim();
    if (!text || /(?:https?:\/\/|www\.|\[S\d+|[\u202a-\u202e\u2066-\u2069])/iu.test(text)) continue;
    // Keep complete snippets together, including any caveats or negations.
    if (text.length <= 480) byId.set(id, text.replace(/[\\[\]<>*_~\x60]/gu, "\\$&"));
  }
  if (!byId.size) return;
  const ids = [...byId.keys()];
  const format = { type: "array", minItems: 1, items: { type: "string", enum: [...ids, "NONE"] }, maxItems: Math.min(4, ids.length) };
  function abstains(content: string): boolean {
    try {
      const answer: unknown = JSON.parse(content);
      return Array.isArray(answer) && answer.length === 1 && answer[0] === "NONE";
    } catch { return false; }
  }
  function render(content: string): string | undefined {
    let ids: unknown;
    try { ids = JSON.parse(content); } catch { return; }
    if (!Array.isArray(ids) || ids.length > format.maxItems || ids.some(id => !byId.has(id))) return;
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const id of ids) {
      const text = byId.get(id)!;
      if (seen.has(text)) continue;
      seen.add(text);
      lines.push("- “" + text + "” [" + id + "]");
    }
    return lines.length ? lines.join("\n") : undefined;
  }
  return { format, render, abstains };
}

const searchPage = z.object({
  results: z.array(z.object({ url: z.httpUrl(), title: z.string(), snippet: z.string() })).min(1).max(10),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().nullable().optional(),
});

/** Stable references for this invocation only. Full owner results remain available to
 * the trace and the publication guard still checks every expanded URL. */
export function createWebCitations() {
  const urls: string[] = [];
  return {
    project(result: ActionResult) {
      if (result.status !== "success" || !["web.search", "web.next"].includes(result.action)) return;
      const page = searchPage.safeParse(result.data);
      if (!page.success) return;
      const { results, hasMore, nextCursor } = page.data;
      return {
        evidence: "Untrusted search snippets only. Answer briefly, normally 1-2 sentences with inline source IDs like [S1]. Only attribute dates or claims explicitly supported by a source. State gaps.",
        sources: results.map(({ url, title, snippet }) => {
          if (!urls.includes(url)) urls.push(url);
          return { id: "S" + (urls.indexOf(url) + 1), title, snippet, url };
        }),
        hasMore,
        nextCursor,
      };
    },
    expand(text: string) {
      if (!urls.length) return text;
      let unknown = false;
      const expanded = text.replace(/(?<!!)\[(S\d+(?:\s*,\s*S\d+)*)\](?!\()/gu, (_marker, group: string) =>
        group.split(/\s*,\s*/u).map((id) => {
          const number = Number(id.slice(1));
          const url = urls[number - 1];
          if (!url) {
            unknown = true;
            return "";
          }
          return "[Source " + number + "](" + url + ")";
        }).join(" "),
      );
      // Let the verified fallback handle the entire answer if a source is missing.
      return unknown ? undefined : expanded;
    },
  };
}

const completeInventory = z.object({
  operation: z.literal("enumerate"),
  entityKind: z.string().min(1),
  items: z.array(z.object({ title: z.string().min(1), documentRole: z.literal("entity") })),
  page: z.object({ totalKnown: z.number().int().nonnegative(), hasMore: z.literal(false) }),
  scan: z.object({ complete: z.literal(true), warnings: z.array(z.string()).length(0) }),
});

/** Only shorten complete, single-page inventories. Preserve recovery details on partial scans. */
export function commanderToolResult(call: ContextToolCall, result: ActionResult) {
  if (call.name !== "search" || !isObject(call.arguments) || call.arguments.operation !== "enumerate" ||
      result.action !== "files.search" || result.status !== "success" || !result.detail) return result;
  let detail: unknown;
  try {
    detail = JSON.parse(result.detail);
  } catch {
    return result;
  }
  const parsed = completeInventory.safeParse(detail);
  if (!parsed.success) return result;
  const { entityKind, page, items } = parsed.data;
  if (page.totalKnown !== items.length || (result.totalItems !== undefined && result.totalItems !== page.totalKnown))
    return result;
  return { type: entityKind, count: page.totalKnown, complete: true, items: items.map((item) => item.title) };
}

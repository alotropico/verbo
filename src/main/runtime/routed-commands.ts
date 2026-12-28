import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";
import { projectFile } from "./project-lookup";
import type { LocalIntent } from "../agents/preparation/routing-output";

export type BoundCall = { name: string; args: Record<string, unknown> };

/** Only allow path components quoted by the user. The owner still validates the actual path and revision. */
function literalComponent(value: string, text: string): string | undefined {
  const name = value.trim();
  if (!name || name.length > 180 || /[<>:"/\\|?*\p{Cc}]|^\.+$/u.test(name)) return;
  const start = text.toLowerCase().indexOf(name.toLowerCase());
  if (start < 0 || /[\p{L}\p{N}_/\\]/u.test(text[start - 1] ?? "") ||
      /[\p{L}\p{N}_/\\]/u.test(text[start + name.length] ?? "")) return;
  return name;
}

export function noteBinding(
  intent: LocalIntent | undefined, request: string, previous: string | undefined, vault: string,
): BoundCall | undefined {
  if (!intent || !("title" in intent)) return;
  const title = literalComponent(intent.title, request) ?? (previous && literalComponent(intent.title, previous));
  if (!title) return;
  const path = /\.md$/iu.test(title) ? title : title + ".md";
  if (intent.intent === "note_edit") return { name: "obsidian.read", args: { vault, path } };
  const folder = literalComponent(intent.destination, request);
  if (folder && !/\.md$/iu.test(folder)) return { name: "obsidian.move", args: { vault, path, to: folder + "/" + path } };
  return undefined;
}

/** Only typed, read-only operations can run as the first observation. */
export function initialObservation(intent: LocalIntent, root?: string): BoundCall | undefined {
  switch (intent.intent) {
    case "check_ags_health": return { name: "ags.hosts", args: {} };
    case "projects.list":
    case "environment.platform":
    case "software.list":
    case "ags.hosts":
      return { name: intent.intent, args: {} };
    case "code_lookup":
    case "note_lookup": {
      // Probe names without opening every file on a mounted drive. Keep a
      // distinctive identifier even when the router also emitted a verb.
      const words = intent.query.match(/[\p{L}\p{N}]+/gu) ?? [];
      const code = intent.intent === "code_lookup";
      const anchor = words.find((word) => /\p{Lu}.*\p{Lu}|\p{Ll}\p{Lu}/u.test(word))
        ?? words.slice(1).find((word) => /^\p{Lu}/u.test(word))
        ?? words[0];
      if (!root || !anchor) return;
      const terms = [...new Set(words.map((word) => word.toLowerCase()).filter((word) =>
        word.length >= 3 && word.length <= 40 && word !== root.split("/").at(-1)?.toLowerCase()))].slice(0, 4);
      const alternatives = code && terms.length > 1;
      const query = alternatives ? terms.join("|") : (code ? terms[0] ?? anchor : anchor).slice(0, 100);
      return { name: "files.search", args: { root, mode: "filename", query, ...(alternatives ? { regex: true } : {}),
        entryType: "files", maxDepth: code ? 4 : 2, profile: code ? "code" : "documents" } };
    }
    default: return;
  }
}

/** Prefer declarations over imports for an unbound source location. The only
 * variable pattern components are identifier fragments, never user regexes. */
export function declarationSearch(root: string, request: string, hint?: string): BoundCall | undefined {
  const terms = new Set<string>();
  const prefix = String.raw`\b(?:function|class|def|fn|func|struct|export\s+const)\s+[\w$]{0,80}(?:`;
  for (const word of ((hint ?? "") + " " + request).match(/[a-zA-Z_][a-zA-Z_0-9]{3,}/gu) ?? []) {
    if (terms.size >= 12) break;
    if (/^(?:what|which|when|where|that|this|does|have|from|with|would|could|please)$/iu.test(word)) continue;
    if (word.length > 48 || prefix.length + [...terms].join("|").length + word.length + 2 > 200) continue;
    terms.add(word.toLowerCase());
  }
  if (!terms.size) return;
  return { name: "files.search", args: { root, mode: "content", profile: "code", regex: true,
    query: prefix + [...terms].join("|") + ")", groupBy: "match", snippetChars: 120 } };
}

const searchResults = z.object({
  items: z.array(z.object({
    path: z.string(), type: z.string(), line: z.number().int().positive().optional(), snippet: z.string().optional(),
  })), page: z.object({ hasMore: z.boolean() }).optional(),
});

function detail(result: ActionResult): unknown {
  try { return result.detail ? JSON.parse(result.detail) : result.data; } catch { return undefined; }
}

// Search a literal stem in declarations rather than exhausting Alo's
// per-file snippet allowance on unrelated exports at the top of the file.
function moduleStem(filename: string): string | undefined {
  const word = filename.replace(/\.[^.]+$/u, "").toLowerCase();
  if (!/^[a-z][a-z0-9]{3,39}$/u.test(word)) return;
  const stem = word.replace(/(?:ing|ers?|s)$/u, "");
  return stem.length >= 4 ? stem : word;
}

function declarationPattern(term?: string) {
  const symbol = term ? String.raw`[\w$]{0,80}${term}` : String.raw`[\w$]+`;
  return String.raw`^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const)|(?:pub\s+)?(?:fn|def|func|class))\s+${symbol}`;
}

/** A search can return just a heading. Fetch bounded evidence via the ordinary dispatcher.
 * Use only paths actually returned inside the selected root. No model-supplied paths.
 */
export function supportingReads(first: BoundCall, result: ActionResult, checkHealth = false): BoundCall[] {
  if (checkHealth && first.name === "ags.hosts" && result.action === first.name && result.status === "success") {
    const hosts = z.object({ checkConfigured: z.literal(true), hosts: z.array(z.object({ alias: z.string().min(1) })).max(8) })
      .safeParse(detail(result));
    return hosts.success ? hosts.data.hosts.map(({ alias }) => ({ name: "ags.check", args: { host: alias } })) : [];
  }
  if (first.name !== "files.search" || result.action !== first.name || result.status !== "success") return [];
  const root = first.args.root;
  const page = searchResults.safeParse(detail(result));
  if (!page.success || typeof root !== "string") return [];
  const code = first.args.profile === "code";
  const hits = page.data.items.filter(({ type, path }) => type === "file" && projectFile(root, path) === path);
  if (first.args.mode === "filename") {
    const query = String(first.args.query).toLowerCase();
    const stem = (path: string) => path.split("/").at(-1)!.replace(/\.[^.]+$/u, "").toLowerCase();
    const terms = query.split("|");
    const score = (path: string) => terms.reduce((sum, term) => sum +
      Number(stem(path) === term) * 4 + Number(stem(path).startsWith(term)) + Number(stem(path).includes(term)), 0);
    const candidates = hits.filter(({ path }) => !code || !/(?:\.(test|spec)\.|\/__tests__\/|\.d\.ts$)/iu.test(path))
      .sort((a, b) => score(b.path) - score(a.path) || a.path.length - b.path.length);
    if (!candidates.length && !hits.length && !page.data.items.length) {
      if (typeof first.args.maxDepth === "number") {
        const { maxDepth: _, ...args } = first.args;
        return [{ name: "files.search", args }];
      }
      if (!code) return [{ name: "files.search", args: { ...first.args, mode: "content" } }];
      const declarations = declarationSearch(root, query);
      return declarations ? [declarations] : [];
    }
    if (code) {
      // Prefer source over adjacent documentation. Exact module names
      // outrank files matching only a fragment of the query.
      const source = candidates.filter(({ path }) => !/\.(?:md|markdown|txt|json|ya?ml|toml|ini)$/iu.test(path));
      const exact = source.filter(({ path }) => terms.includes(stem(path)));
      // Limit content inspection to verified source files. A glob can only
      // contain a literal basename here, never characters with glob syntax.
      return (exact.length ? exact : source).slice(0, 2).flatMap(({ path }) => {
        const slash = path.lastIndexOf("/") + 1;
        const glob = path.slice(slash);
        if (!/^[\p{L}\p{N}_. -]+$/u.test(glob)) return [];
        return [{ name: "files.search", args: {
          root: path.slice(0, slash), glob, maxDepth: 1, profile: "code", mode: "content",
          regex: true, groupBy: "match", snippetChars: 120,
          query: declarationPattern(moduleStem(glob)),
        } }];
      });
    }
    return candidates.slice(0, 3).map(({ path }) => ({
      name: "files.read", args: { path, startLine: 1, lineCount: 80 },
    }));
  }
  if (code && first.args.regex === true) {
    const declarations = hits.filter((hit) => hit.line && hit.snippet &&
      (!first.args.glob || hit.path === String(root) + first.args.glob));
    if (typeof first.args.glob === "string") {
      if (!declarations.length) {
        if (first.args.query !== declarationPattern())
          return [{ name: first.name, args: { ...first.args, query: declarationPattern() } }];
        return [{ name: "files.read", args: { path: root + first.args.glob, startLine: 1, lineCount: 32 } }];
      }
      const term = moduleStem(first.args.glob);
      const score = (snippet: string) => {
        const name = /\b(?:function|class|const|fn|def|func)\s+([\w$]+)/u.exec(snippet)?.[1]?.toLowerCase();
        return (term && name?.startsWith(term) ? 4 : 0) + Number(/\basync\b/u.test(snippet)) + Number(/\bfunction\b/u.test(snippet));
      };
      declarations.sort((a, b) => score(b.snippet!) - score(a.snippet!));
      declarations.splice(score(declarations[0]!.snippet!) >= 4 ? 1 : 2);
      return declarations.map(({ path, line }) => ({
        name: "files.read", args: { path, startLine: line, lineCount: 64 },
      }));
    }
    return declarations.slice(0, 3).map(({ path, line }) => ({
      name: "files.read", args: { path, startLine: line, lineCount: 16 },
    }));
  }
  if (code) {
    const query = String(first.args.query).toLowerCase();
    hits.sort((a, b) => Number(b.path.toLowerCase().includes(query)) - Number(a.path.toLowerCase().includes(query)));
  }
  return hits.slice(0, 3).map(({ path, line }) => ({
    name: "files.read", args: { path, startLine: Math.max(1, (line ?? 1) - 2), lineCount: code ? 10 : 24 },
  }));
}

const noteHits = z.object({ more: z.literal(false), matches: z.array(z.object({ path: z.string() })).min(1) });
const noteText = z.object({ path: z.string(), text: z.string(), partial: z.literal(false) });

/** Drop the search index only when the same vault supplied every matched
 * document in full. Preserve the original evidence on gaps or truncation. */
export function compactVaultEvidence(facts: string[], vault: string): string[] {
  if (facts.length < 2) return facts;
  try {
    const { matches } = noteHits.parse(JSON.parse(facts[0]!));
    const docs = facts.slice(1).map((fact) => noteText.parse(JSON.parse(fact)));
    if (docs.length !== matches.length || docs.some((doc, index) =>
      !doc.path.startsWith(vault + ":/") || doc.path !== matches[index]!.path)) return facts;
    return [JSON.stringify({ vault, notes: docs.map(({ path, text }) => ({ path: path.slice(vault.length + 2), text })) })];
  } catch { return facts; }
}

export function observationView(result: ActionResult, sourceCode = false): unknown {
  if (result.status !== "success") return { status: result.status, summary: result.summary };
  const data = detail(result);
  if (result.action === "files.search") {
    const page = searchResults.safeParse(data);
    if (page.success) return { matches: page.data.items.slice(0, 10).map(({ path, line, snippet }) => ({ path, line, ...(sourceCode ? { snippet } : {}) })),
      more: page.data.page?.hasMore || page.data.items.length > 10 };
  }
  if (result.action === "files.read") {
    const read = z.object({ path: z.string(), text: z.string(), startLine: z.number().optional(), truncated: z.boolean().optional() }).safeParse(data);
    if (read.success) return { path: read.data.path, ...(sourceCode ? { startLine: read.data.startLine } : {}), text: read.data.text.slice(0, 3500),
      partial: read.data.truncated || read.data.text.length > 3500 };
  }
  return data ?? result.summary;
}

// A complete typed inventory can be displayed without asking a model to infer
// OS edition, permissions or service health from unrelated fields.
const label = z.string().min(1).max(140).regex(/^[\p{L}\p{N}_. -]+$/u);
export function summarizeInventory(first: BoundCall, results: readonly ActionResult[], checkHealth = false): string | undefined {
  const receipt = results[0];
  if (receipt?.action !== first.name || results.some((r) => r.status !== "success" || r.activity === "change")) return;
  const data = detail(receipt);
  if (first.name === "files.search" && first.args.profile === "code" && first.args.regex === true &&
      results.length === 2 && results[1]?.action === "files.read") {
    // Only one complete match, re-read through the owner. Never use the
    // search snippet on its own or treat a comment as a declaration.
    const page = searchResults.extend({
      page: z.object({ hasMore: z.literal(false), totalKnown: z.literal(1) }),
      scan: z.object({ complete: z.literal(true), warnings: z.array(z.unknown()).max(0) }),
    }).safeParse(data);
    const read = z.object({ path: z.string(), startLine: z.number(), text: z.string() }).safeParse(detail(results[1]));
    if (!page.success || !read.success || page.data.items.length !== 1) return;
    const hit = page.data.items[0]!;
    if (typeof first.args.root !== "string" || hit.type !== "file" || projectFile(first.args.root, hit.path) !== hit.path ||
        hit.path !== read.data.path || hit.line !== read.data.startLine || /[\x60\r\n]/u.test(hit.path)) return;
    const firstLine = read.data.text.split("\n", 1)[0]?.trim();
    if (!firstLine || firstLine !== hit.snippet?.trim()) return;
    const name = /^(?:(?:export|default|public|private|async|pub|static|abstract|final)\s+)*(?:class|function|fn|def|func|struct|const)\s+([a-zA-Z_$][\w$]*)/u.exec(firstLine)?.[1];
    if (!name) return;
    return "I found one matching declaration, \x60" + name + "\x60, in \x60" + hit.path + "\x60 at line " + hit.line + ".";
  }
  if (first.name === "environment.platform" && results.length === 1) {
    const platform = z.object({ platform: label, release: label, arch: label }).safeParse(data);
    if (!platform.success) return;
    const { platform: os, release, arch } = platform.data;
    const family = ({ win32: "Windows", darwin: "macOS", linux: "Linux" } as Record<string, string>)[os];
    return "Verbo is running on " + (family ? family + " (" + os + ")" : os) +
      ", architecture " + arch + ". The system reports release " + release + ".";
  }
  if (first.name === "projects.list" && results.length === 1) {
    const list = z.object({ projects: z.array(z.object({ alias: label, name: label, write: z.boolean() })).max(30),
      page: z.object({ hasMore: z.literal(false), total: z.number() }) }).safeParse(data);
    if (!list.success || list.data.page.total !== list.data.projects.length) return;
    if (!list.data.projects.length) return "There are no registered projects.";
    return "Registered projects\n" + list.data.projects.map(({ alias, name, write }) =>
      "- " + name + (name === alias ? "" : " (" + alias + ")") + (write ? " — write access enabled" : " — write access disabled")).join("\n");
  }
  if (first.name === "ags.hosts" && checkHealth) {
    const list = z.object({ hosts: z.array(z.object({ alias: label })).min(1).max(8), checkConfigured: z.literal(true) }).safeParse(data);
    if (!list.success || results.length !== 1 + list.data.hosts.length) return;
    const entries: string[] = [];
    for (const [i, { alias }] of list.data.hosts.entries()) {
      const result = results[i+1]!;
      if (result.action !== "ags.check") return;
      const check = z.object({ host: z.literal(alias), exitCode: z.literal(0), timedOut: z.literal(false) }).safeParse(detail(result));
      if (!check.success) return;
      entries.push("- " + alias + " — check passed (exit code 0)");
    }
    return "Registered AGS hosts\n" + entries.join("\n");
  }
  return undefined;
}

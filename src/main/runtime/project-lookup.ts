import { posix } from "node:path";
import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";

export function projectFile(root: string, path: string): string | undefined {
  const prefix = root.replace(/\/?$/u, "/");
  const normalized = path.replaceAll("\\", "/");
  const relative = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized.replace(/^\.\//u, "");
  if (/[:*?"<>|\u0000-\u001f]/u.test(relative) || relative.split("/").some((part) => !part || /[. ]$/u.test(part))) return;
  return prefix + relative;
}

const searchPage = z.object({ items: z.array(z.object({ path: z.string(), line: z.number().int().positive().optional() })) });
const readPage = z.object({ path: z.string(), text: z.string(), startLine: z.number().int().positive() });
const source = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|cpp|hpp|c|h|rb|php|swift|css|scss|html|sql|sh|ps1|json|ya?ml|toml|xml|ini)$/iu;

/** Keep search positions and source handoffs local to one Commander invocation. */
export function createProjectLookup(root: string, symbol: string) {
  const prefix = root.replace(/\/?$/u, "/");
  const matches = new Map<string, number>();
  const inspected = new Set<string>();
  const linked = new Map<string, string>();
  let lastRead: string | undefined;
  let sawMatches = false;
  let corrections = 0;

  function observe(result: ActionResult): string | undefined {
    if (!result.detail || !["success", "partial"].includes(result.status)) return;
    let raw: unknown;
    try { raw = JSON.parse(result.detail); } catch { return; }
    if (result.action === "files.search") {
      const page = searchPage.safeParse(raw);
      if (!page.success) return;
      for (const hit of page.data.items) {
        if (!hit.path.startsWith(prefix)) continue;
        sawMatches = true;
        if (hit.line) matches.set(hit.path, hit.line);
      }
      return;
    }
    if (result.action !== "files.read") return;
    const page = readPage.safeParse(raw);
    if (!page.success) return;
    const { path, text, startLine } = page.data;
    if (!path.startsWith(prefix) || !source.test(path) || /(?:\.(?:test|spec)\.|\/__tests__\/)/u.test(path)) return;
    lastRead = path;
    const hit = matches.get(path);
    const lines = text.split("\n");
    if (!text.includes(symbol) && !(hit && hit >= startLine && hit < startLine + lines.length)) return;
    inspected.add(path);
    // Follow repository-relative JSDoc source links only within the selected checkout.
    for (const match of text.matchAll(/@see\s+\[([^\]\n]+)\]\((\.\.?\/[^\s)#]+)\)/gu)) {
      const target = projectFile(root, posix.join(posix.dirname(path.slice(prefix.length)), match[2]));
      if (target && source.test(target)) linked.set(target, source.test(match[1]) ? match[1] : target.slice(prefix.length));
    }
    return [...linked.keys()].find((target) => !inspected.has(target))?.slice(prefix.length);
  }

  function review(reply: string): { feedback: string } | { content: string } | undefined {
    if (!sawMatches && !lastRead) return;
    const pending = [...linked.keys()].find((path) => !inspected.has(path));
    const missingCitation = [...linked].find(([path, label]) => !reply.includes(label) && !reply.includes(path.slice(prefix.length)))?.[1];
    let feedback: string;
    if (pending) {
      feedback = `Follow the source link to ${pending.slice(prefix.length)}. Search that exact path for ${symbol}, then read the matching code.`;
    } else if (!inspected.size) {
      feedback = `Read the implementation around a source match for ${symbol}. Use search with path to locate the matching line${lastRead ? " in " + lastRead.slice(prefix.length) : ""}. A tool declaration alone does not establish behavior.`;
    } else if (missingCitation) {
      feedback = `Explain the call chain and cite the linked implementation at ${missingCitation}.`;
    } else return;
    if (++corrections <= 3) return { feedback };
    const evidence = [...inspected].map((path) => path.slice(prefix.length)).join(", ");
    return { content: `I couldn't verify a complete implementation trace for ${symbol}.${evidence ? " I inspected " + evidence + "." : ""}` };
  }

  return { matches, observe, review };
}

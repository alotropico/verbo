import type { ReminderDraft } from "../agents/preparation/routing-output";
import { posix } from "node:path";
import { notePathSchema } from "../../shared/obsidian";
import type { ResolvedNotePolicy } from "../../shared/note-policy";

/** Reject operational responses in generated prose before retaining a draft.
 * User-provided literal text is handled separately. */
export function invalidNoteDraft(body: string): boolean {
  const text = body.trim();
  if (!text) return true;
  const refusal = /^(?:(?:i['’]m +)?sorry[,!. ]+)?(?:i(?:['’]m)? +)?(?:can(?:not|['’]t)|(?:am )?unable to|do(?: not|n['’]t) have (?:the )?(?:permission|access)|lack (?:the )?(?:permission|access)|permission denied)\b/iu;
  const operational = /\b(?:vault|obsidian|permissions?|shell|powershell|files?|filesystem|notes?|tools?)\b/iu;
  const lead = text.slice(0, 500).replace(/^[#>*\s-]+/u, "");
  const prose = text.match(/^# [^\r\n]+\r?\n\s*([^\r\n]+)/u)?.[1]?.replace(/^[>*\s-]+/u, "");
  return [lead, prose].some((line) => line && refusal.test(line) && operational.test(line.slice(0, 400)));
}

export function explicitNotePath(request: string): string | undefined {
  request = withoutLiteralBody(request);
  // Source URLs are content references, never vault-relative destinations.
  request = request.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"`'“”]+/giu, " ");
  const match =
    request.match(/\b[a-z][a-z0-9-]*:\/([^\s"`']+\.md)\b/iu) ??
    request.match(/\b(?:path|at)\b\s*[=:]?\s*"([^"\r\n]+\.md)"/iu) ??
    request.match(/\b(?:path|at)\b\s*[=:]?\s*“([^”\r\n]+\.md)”/iu) ??
    request.match(/\b(?:path|at)\b\s*[=:]?\s*'([^'\r\n]+\.md)'/iu) ??
    request.match(/\b(?:path|at)\b\s*[=:]?\s*\x60([^\x60\r\n]+\.md)\x60/iu) ??
    request.match(/\b(?:path|at)\b\s*[=:]?\s*["`']?([^\s"`']+\.md)\b/iu) ??
    request.match(/["`']([^"`']+\/[\w .-]+\.md)["`']/u);
  if (!match) return;
  const parsed = notePathSchema.safeParse(match[1]!.replace(/\\/gu, "/"));
  if (/^[a-z]:[\\/]/iu.test(match[0]) || /^[a-z]:[\\/]/iu.test(match[1]!) || !parsed.success)
    throw new Error("Choose a relative Markdown path inside the selected vault; no note was written.");
  return parsed.data;
}
function literalNoteSpan(request: string): { body: string; from: number; to: number } | undefined {
  const fenced = request.match(/(?:literal|exact(?:ly)?|text|body|content)[\s\S]*?```(?:text|md|markdown)?\r?\n([\s\S]*?)\r?\n```/iu);
  if (fenced) {
    const closing = fenced[0].lastIndexOf("```");
    const to = fenced.index! + closing - (fenced[0][closing - 2] === "\r" ? 2 : 1);
    return { body: fenced[1]!, from: to - fenced[1]!.length, to };
  }
  const quoted = request.match(
    /\b(?:with\s+(?:the\s+)?(?:exact\s+)?(?:text|content|body)|(?:text|content|body)\s*(?:is|(?:should|must)\s+be|:)|exactly)\s*(?:“([\s\S]*?)”|"((?:\\.|[^"\\])*)")/iu,
  );
  const body = quoted?.slice(1).find((value) => value !== undefined);
  if (!quoted || body === undefined) {
    const unquoted = /\bwith the (?:exact )?text\s+([^\r\n"“][^\r\n]*)$/iu.exec(request);
    if (!unquoted) return;
    return { body: unquoted[1]!, from: request.length - unquoted[1]!.length, to: request.length };
  }
  const to = quoted.index! + quoted[0].length - 1;
  return { body, from: to - body.length, to };
}
function withoutLiteralBody(request: string): string {
  const literal = literalNoteSpan(request);
  return literal ? request.slice(0, literal.from) + " " + request.slice(literal.to) : request;
}
export function literalNoteBody(request: string): string | undefined {
  return literalNoteSpan(request)?.body;
}
/** A whole-body replacement has no selection, condition or trailing instruction to interpret. */
export function explicitNoteReplacement(request: string): string | undefined {
  const match = /^(?:please\s+)?(?:change|replace|set)\s+(?:the\s+)?(?:text|body|content)\s+(?:to|with)\s+(?:"([^"\\]+)"|“([^“”]+)”)[.!]?$/iu.exec(request.trim());
  return match?.[1] ?? match?.[2];
}
/** Only a complete, standalone creation instruction can skip model classification.
 * Match the destination outside the quoted body and reject conditions or extra actions.
 */
export function explicitNoteCreation(request: string): { vault: string; body: string } | undefined {
  const literal = literalNoteSpan(request);
  if (!literal?.body) return;
  const before = request.slice(0, literal.from).trim();
  const after = request.slice(literal.to).trim();
  if (!/^["”][.!]?(?:\s+(?:tell me|show|return) (?:the )?(?:resulting )?path[.!]?)?$/iu.test(after)) return;
  const instruction = before.match(
    /^(?:please\s+)?create (?:a )?(?:new )?note (?:called|named) (?:"[^"\r\n]+"|“[^”\r\n]+”|[\p{L}\p{N}_-]+) in (?:my |the )?obsidian ([\p{L}\p{N}_-]+) vault(?:['’]s root| root)?[.,]?\s+(.+)$/iu,
  );
  if (!instruction || !/^(?:with (?:the )?(?:exact )?(?:text|content|body)|(?:its )?(?:text|content|body)\s*(?:is|(?:should|must) be|:))\s*["“]$/iu.test(instruction[2]!)) return;
  return { vault: instruction[1]!.toLowerCase(), body: literal.body };
}

export function notePolicyQuery(request: string, vault: string): { vault: string; folder?: string; template?: string; reminder: boolean } {
  const policyRequest = withoutLiteralBody(request);
  const path = explicitNotePath(request);
  const folder = path
    ? posix.dirname(path)
    : /\b(?:vault(?:['’]s)?\s+root|root of (?:the |my )?vault)\b/iu.test(policyRequest)
      ? ""
      : policyRequest.match(/\b(?:in|under|to)\s+["`]?([\w .-]+\/)/iu)?.[1]?.replace(/\/$/u, "");
  const template = policyRequest.match(/\btemplate\s+["`]([^"`]+)["`]/iu)?.[1];
  return {
    vault,
    ...(folder !== undefined ? { folder: folder === "." ? "" : folder } : {}),
    ...(template ? { template } : {}),
    reminder: /\b(?:remind me|remember (?:to|\p{L}+ing)|(?:a|new|create (?:a )?)reminder|to-?do|task (?:to|for))\b/iu.test(policyRequest),
  };
}
function explicitNoteName(request: string): string | undefined {
  const nameMatch = withoutLiteralBody(request).match(
    /\b(?:called|named)\s+(?:"([^"]+)"|“([^”]+)”|`([^`]+)`|'([^']+)'|([\p{L}\p{N}_-]+(?:\.md)?))/iu,
  );
  return nameMatch
    ?.slice(1)
    .find((value) => value !== undefined)
    ?.replace(/\.md$/iu, "");
}

/** A name explicitly bound to the note cannot also select a folder from that same mention. */
export function bindReminderName(request: string, draft: ReminderDraft): ReminderDraft {
  const name = explicitNoteName(request);
  if (!name) return draft;
  const isNameOnly = draft.folder === name && request.indexOf(name) === request.lastIndexOf(name);
  return { ...draft, title: draft.title || name, folder: isNameOnly ? undefined : draft.folder };
}

export function composeNewNote(
  request: string,
  generatedBody: string,
  policy: ResolvedNotePolicy,
): {
  path: string;
  content: string;
  notePolicy: { folder: string; templateId: string; templateHash: string; literal: boolean };
} {
  const literal = literalNoteBody(request);
  const explicit = explicitNoteName(request);
  // A draft can lead with a plain title instead of a Markdown heading.
  // Recover it only if the full title occurs verbatim in the user's instruction.
  const lead = generatedBody.match(/^([^:\r\n]{1,100})(?::[ \t]+|\r?\n)/u);
  if (!literal && explicit && lead && policy.templateId === "builtin:note-v1" &&
      lead[1]!.startsWith(explicit + " ") && withoutLiteralBody(request).includes(lead[1]!)) {
    generatedBody = "# " + lead[1] + "\n\n" + generatedBody.slice(lead[0].length).trimStart();
  }
  const heading = generatedBody.match(/^#\s+(.+)\r?\n/u)?.[1];
  const title =
    (heading ?? generatedBody.split(/\r?\n/u)[0] ?? "Note")
      .replace(/^[-*]\s*(?:\[[ x]\]\s*)?/iu, "")
      .trim()
      .slice(0, 100) || "Note";
  const named = explicit && heading && heading.startsWith(explicit + " ") && request.includes(heading) &&
    heading.length <= 100 ? heading : explicit;
  const fileName = `${
    (named ?? title)
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .trim()
      .replace(/\s+/gu, "-")
      .toLowerCase() || "note"
  }.md`;
  const path = explicitNotePath(request) ?? posix.join(policy.folder, fileName);
  notePathSchema.parse(path);
  const titleThenTask =
    policy.templateId === "builtin:reminder-v1" &&
    !heading &&
    !/^\s*[-*]\s*\[[ x]\]/iu.test(generatedBody) &&
    /^[^\r\n]+\r?\n\s*[-*]\s*\[[ x]\]/iu.test(generatedBody);
  const body =
    policy.templateId === "builtin:note-v1"
      ? generatedBody
      : heading
        ? generatedBody.replace(/^#\s+.+\r?\n\s*/u, "") || title
        : generatedBody;
  const reminderBody = titleThenTask ? generatedBody.replace(/^[^\r\n]+\r?\n\s*/u, "") : body;
  const content =
    literal ??
    policy.template.replace(/\{\{(title|body)\}\}/gu, (_match, key: string) =>
      key === "title" ? title : policy.templateId === "builtin:reminder-v1" ? reminderBody.replace(/^\s*[-*]\s*\[[ x]\]\s*/iu, "") : body,
    );
  return {
    path,
    content,
    notePolicy: { folder: policy.folder, templateId: policy.templateId, templateHash: policy.templateHash, literal: literal !== undefined },
  };
}

export type SectionEdit = { text: string; shorten: boolean };

function labelWords(value: string): string {
  return value.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)?.join(" ") ?? "";
}

type Heading = { label: string; start: number; end: number; level: number };

// Keep source offsets instead of serializing Markdown again. Skip front matter
// and fenced examples, but never splice through a code block.
function sectionBoundaries(source: string): { headings: Heading[]; protectedLines: number[] } {
  const headings: Heading[] = [];
  const protectedLines: number[] = [];
  let fence: string | undefined;
  let frontmatter = false;
  let previous: { label: string; start: number } | undefined;
  for (const row of source.matchAll(/^([^\r\n]*)(?:\r?\n|$)/gmu)) {
    const start = row.index!;
    const line = start === 0 ? row[1]!.replace(/^\uFEFF/u, "") : row[1]!;
    const end = start + row[0].length;
    if (start === 0 && /^---[ \t]*$/u.test(line)) { frontmatter = true; continue; }
    if (frontmatter) {
      if (/^(?:---|\.\.\.)[ \t]*$/u.test(line)) frontmatter = false;
      continue;
    }
    if (fence) {
      if (line.trimStart().startsWith(fence) && /^ {0,3}(?:`+|~+)[ \t]*$/u.test(line)) fence = undefined;
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) { protectedLines.push(start); previous = undefined; continue; }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/u.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/u.exec(line);
    if (atx) {
      headings.push({ start, end, level: atx[1]!.length, label: labelWords(atx[2] ?? "") });
    } else if (underline && previous) {
      headings.push({ start: previous.start, end, label: previous.label, level: line.includes("=") ? 1 : 2 });
    } else if (line.trim() && !/^(?: {4}|\t)/u.test(line)) {
      previous = { start, label: labelWords(line) };
      continue;
    }
    previous = undefined;
  }
  return { headings, protectedLines };
}

export type NoteSelection =
  | { kind: "whole" }
  | { kind: "unresolved" }
  | { kind: "section"; text: string; replace: (replacement: string) => string };

/** The routing hint is not authority. Require a unique heading in both
 * the user's request and the retained source. Ambiguity never widens scope. */
export function selectNoteSection(request: string, source: string, hint?: string, title?: string): NoteSelection {
  const { headings, protectedLines } = sectionBoundaries(source);
  const words = " " + labelWords(request) + " ";
  const wanted = labelWords(hint ?? "");
  const note = labelWords(title?.replace(/\.md$/iu, "") ?? "");
  const matches = headings.filter(({ label, level }) =>
    label && words.includes(" " + label + " ") &&
    (wanted ? label === wanted : level > 1 && label !== note && label.length > 2));
  if (!matches.length && !hint?.trim()) return { kind: "whole" };
  if (matches.length !== 1) return { kind: "unresolved" };
  const heading = matches[0]!;
  const start = heading.end;
  const end = headings[headings.indexOf(heading) + 1]?.start ?? source.length;
  const original = source.slice(start, end);
  const text = original.trim();
  if (!text || protectedLines.some((offset) => offset >= start && offset < end)) return { kind: "unresolved" };
  const offset = start + original.indexOf(text);
  const newline = source[heading.end - 2] === "\r" ? "\r\n" : "\n";
  return {
    kind: "section", text,
    replace: (replacement) => source.slice(0, offset) + replacement.trim().replace(/\r\n?|\n/gu, newline) +
      source.slice(offset + text.length),
  };
}

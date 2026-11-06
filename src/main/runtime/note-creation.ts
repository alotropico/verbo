import { posix } from "node:path";
import { notePathSchema } from "../../shared/obsidian";
import type { ResolvedNotePolicy } from "../../shared/note-policy";

export function explicitNotePath(request: string): string | undefined {
  request = withoutLiteralBody(request);
  // Source URLs are content references, never vault-relative destinations.
  request = request.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"`'“”]+/giu, " ");
  const match =
    request.match(/\b[a-z][a-z0-9-]*:\/([^\s"`']+\.md)\b/iu) ??
    request.match(/\b(?:path|at)\s*[=:]?\s*["`']?([^\s"`']+\.md)\b/iu) ??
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
export function notePolicyQuery(request: string, vault: string): { vault: string; folder?: string; template?: string; reminder: boolean } {
  const policyRequest = withoutLiteralBody(request);
  const path = explicitNotePath(request);
  const folder = path
    ? posix.dirname(path)
    : /\b(?:vault root|root of (?:the |my )?vault)\b/iu.test(policyRequest)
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
  const heading = generatedBody.match(/^#\s+(.+)\r?\n/u)?.[1];
  const title =
    (heading ?? generatedBody.split(/\r?\n/u)[0] ?? "Note")
      .replace(/^[-*]\s*(?:\[[ x]\]\s*)?/iu, "")
      .trim()
      .slice(0, 100) || "Note";
  const nameMatch = withoutLiteralBody(request).match(
    /\b(?:called|named)\s+(?:"([^"]+)"|“([^”]+)”|`([^`]+)`|'([^']+)'|([\p{L}\p{N}_-]+(?:\.md)?))/iu,
  );
  const named = nameMatch
    ?.slice(1)
    .find((value) => value !== undefined)
    ?.replace(/\.md$/iu, "");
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

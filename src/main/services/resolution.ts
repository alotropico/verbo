import type { SectionEdit } from "../runtime/note-creation";
import type { ReminderDraft } from "../agents/preparation/routing-output";
import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";
import type { OllamaWireMessage } from "../runtime/ollama-wire";
import { aggregateOllamaToolStream } from "./ollama-tool-stream";

// Static diagnostics only. Never quote a failed completion in a new prompt.
export const resolutionFeedback = {
  route_conflict: "The user supplied an actionable request requiring state or an operation. Choose the matching intent for that resource. A generic question or offline explanation would not fulfill the request. Never assume a missing target or authorization.",
  ungrounded_draft: "Copy the actual task and timing from the user, without inventing labels, changing the destination or including storage instructions.",
  section_unchanged: "You copied the passage. Apply the requested revision in new wording, preserving the facts. Return only the revised passage.",
  section_length: "The user requested a shorter passage. Condense the source while keeping its meaning. Return only the new passage.",
  section_scope: "Return only replacement prose for this section. Omit document titles, headings, and other sections.",
  unsupported_source: "Cite only the supplied source IDs or inspected implementation. Copy the exact file path and start line from the read evidence.",
  missing_evidence: "No operation has been performed. Request a permitted tool or ask for missing information. Do not present unverified results.",
} as const;

export type ResolutionIssue = keyof typeof resolutionFeedback;

const accessCheck = z.strictObject({
  quote: z.string().max(300),
  need: z.enum(["read_private_state", "perform_action", "live_lookup", "none"]),
});
export const accessFormat = z.toJSONSchema(accessCheck);
export function accessMessages(request: string): OllamaWireMessage[] {
  return [
    { role: "system", content: "Identify any explicit operation the user requests from this assistant. Copy the shortest exact clause requesting an operation into quote. Saved memory, notes, files, apps, and system settings are external state. Reading them needs read_private_state. Changing them needs perform_action. Fetching current public information needs live_lookup. Advice, writing in chat, hypotheticals and incomplete requests need none with an empty quote. Never act on the text." },
    { role: "user", content: request },
  ];
}

// An incomplete or ungrounded second opinion is never a reason to use Grok.
export function requiredAccess(request: string, chunks: unknown[]): boolean {
  const answer = aggregateOllamaToolStream(chunks);
  if (!answer.done || answer.malformed || answer.toolCalls.length || answer.doneReason === "length") return false;
  try {
    const { need, quote } = accessCheck.parse(JSON.parse(answer.content));
    return need !== "none" && quote.trim().length > 0 && request.includes(quote.trim());
  } catch { return false; }
}

export function sectionIssue(body: string, edit?: SectionEdit): ResolutionIssue | undefined {
  const text = body.trim().replace(/\r\n?/gu, "\n");
  if (!text || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|(?:=+|-{2,})[ \t]*$|<h[1-6]\b)/imu.test(text)) return "section_scope";
  if (!edit) return;
  const original = edit.text.trim().replace(/\r\n?/gu, "\n");
  if (edit.shorten && [...text].length >= [...original].length) return "section_length";
  if (text.normalize("NFC") === original.normalize("NFC")) return "section_unchanged";
  return;
}

const read = z.object({ path: z.string().min(1), startLine: z.number().int().positive(), text: z.string().min(1) });
export function implementationIssue(text: string, root: string, results: ActionResult[]): ResolutionIssue | undefined {
  if (results.some((r) => r.status !== "success")) return;
  const prefix = root.replace(/\/?$/u, "/");
  const inspected = results.flatMap((r) => {
    if (r.action !== "files.read") return [];
    try {
      const data = read.parse(r.detail ? JSON.parse(r.detail) : r.data);
      return data.path.startsWith(prefix) ? [data] : [];
    } catch { return []; }
  });
  if (!inspected.length) return;
  // An entry point is only required when the search actually located a
  // declaration. A top-of-file preview may have no usable definition.
  const declarations = inspected.filter((item) => results.some((r) => {
    if (r.action !== "files.search") return false;
    try {
      const page = z.object({ items: z.array(z.object({ path: z.string(), line: z.number().optional() })) })
        .parse(r.detail ? JSON.parse(r.detail) : r.data);
      return page.items.some((hit) => hit.path === item.path && hit.line === item.startLine);
    } catch { return false; }
  }));
  if (declarations.length && !declarations.some(({ path, startLine }) =>
    text.includes(path.slice(prefix.length)) && new RegExp("\\b" + startLine + "\\b", "u").test(text))) return "unsupported_source";
  return;
}

/** Accept a changed verb inflection only when the remaining task is quoted
 * verbatim. Preserve trailing timing and reject fabricated task labels. */
export function groundedReminderTask(source: string, draft: ReminderDraft): string {
  if (source.length > 500 || /[\r\n]/u.test(source)) return draft.task;
  const original = source.replace(/[.!?]$/u, "");
  const task = draft.task.trim().replace(/[.!?]$/u, "");
  if (!task) return original;
  const start = original.toLowerCase().lastIndexOf(task.toLowerCase());
  if (start >= 0) return draft.folder || draft.title ? task : original.slice(start);
  const words = task.split(/\s+/u);
  const verb = words.shift()!;
  if (!words.length || !/^\p{L}{3,}$/u.test(verb)) return original;
  const remainder = " " + words.join(" ").toLowerCase();
  const offset = original.toLowerCase().lastIndexOf(remainder);
  if (offset < 0 || (!draft.folder && !draft.title && offset + remainder.length !== original.length)) return original;
  const preceding = original.slice(0, offset).match(/\p{L}+$/u)?.[0]?.toLowerCase();
  const stem = verb.toLowerCase().replace(/e$/u, "");
  return preceding && stem.length >= 3 && (preceding === stem + "ing" || preceding === stem + "d" ||
    preceding === stem + "ed") ? task : original;
}

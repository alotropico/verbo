import { z } from "zod";
import type { BoundCall } from "./routed-commands";

const name = z.string().min(1).max(180);
const question = z.strictObject({ question: z.string().min(1).max(300) });
const file = z.strictObject({ filenames: z.array(name).min(1).max(5), content: z.string().max(16000) });
const memory = z.strictObject({ operation: z.enum(["save_and_list", "save", "list", "clarify"]), text: z.string().max(2000) });
const open = z.strictObject({ project: name, applications: z.array(name).max(4) });

export type CommandPlan = {
  instructions: string;
  format: Record<string, unknown>;
  parse: (content: string) => { calls: BoundCall[] } | { question: string } | undefined;
};

/** One constrained Commander generation may propose dependent commands. Bind literals
 * to the authenticated user text, never the tool transcript. No catalog access here. */
export function commandPlan(intent: string, request: string, root?: string): CommandPlan | undefined {
  const shape = intent === "create_files" && root ? file : intent === "saved_preferences" ? memory :
    intent === "open_project" ? open : undefined;
  if (!shape) return;
  const schema = z.union([shape, question]);
  const format = z.toJSONSchema(shape === memory ? memory : schema);
  delete format.$schema;
  const instructions = shape === file
    ? "List ALL filenames in order, original then any backup copies. Write exact file content with real line breaks. Use one shared content for all."
    : shape === memory ? "Remember means save. If asked to both remember and show, select save_and_list. Copy the preference word for word from the request into text. For list alone leave text empty."
    : "For an explicit request to open a registered project, copy its alias and the requested application names. Never select an application on the user's behalf.";
  return {
    instructions: instructions + " Translate the request to the requested fields. No tools or explanation. Use a question ONLY when necessary details are missing or the request is conditional or negated.",
    format,
    parse(content) {
      let raw: unknown;
      try { raw = JSON.parse(content); } catch { return; }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return;
      const data = parsed.data;
      if ("question" in data) return data;
      const stated = (text: string) => text.length > 0 && request.toLowerCase().includes(text.toLowerCase());
      if ("filenames" in data) {
        const names = data.filenames;
        if (!root || new Set(names.map((n) => n.toLowerCase())).size !== names.length ||
            names.some((n) => !stated(n) || /[\\/:*?"<>|\p{Cc}]|^[. ]|[. ]$/u.test(n))) return;
        const path = root + names[0]!;
        return { calls: [
          { name: "files.create", args: { path, kind: "file", content: data.content } },
          ...names.slice(1).map((n) => ({ name: "files.copy", args: { from: path, to: root + n } })),
        ] };
      }
      if ("operation" in data) {
        if (data.operation === "clarify") return { question: "Which preference should I save or look up?" };
        const calls: BoundCall[] = [];
        if (data.operation !== "list") {
          const text = data.text.trim().replace(/[.!?]$/u, "");
          if (!stated(text)) return;
          // A requested read-back is itself a Commander read. Keep the conversational recipient.
          calls.push({ name: "memory.add", args: { text,
            ...(data.operation === "save_and_list" ? { audiences: ["conversational", "commander"] } : {}) } });
        }
        if (data.operation !== "save") calls.push({ name: "memory.list", args: {} });
        return { calls };
      }
      if (!stated(data.project) || !data.applications.every(stated)) return;
      return { calls: [{ name: "projects.open", args: { project: data.project, applications: data.applications } }] };
    },
  };
}

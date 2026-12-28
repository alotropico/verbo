import { z } from "zod";
import { workflowIdSchema } from "../../../shared/workflows";
import { globalDecisionSchema, type GlobalDecision } from "../decision";

const searchShape = z.strictObject({
  workflowId: z.literal("commander"),
  query: z.string(),
  topic: z.enum(["science", "general"]),
  format: z.enum(["links", "facts", "answer"]),
});
const searchDraft = searchShape.extend({
  query: z.string().trim().min(2).max(128).regex(/^[^\r\n]+$/u),
});
export type SearchDraft = z.infer<typeof searchDraft>;
export type RoutingResult = GlobalDecision | ReminderDraft | SearchDraft | LocalIntent;

const classification = z.strictObject({ workflowId: workflowIdSchema });
const [, resume, disposition, clarify] = globalDecisionSchema.options;
const withPending = z.union([classification, resume, disposition, clarify]);

// The wire draft is content only. The host resolves identity, policy, path and permissions.
const draftShape = z.strictObject({
  workflowId: z.literal("reminder"),
  task: z.string(),
  folder: z.string().optional(),
  title: z.string().optional(),
});
// Keep Ollama's grammar simple. Enforce content limits locally before exposing a draft to the workflow.
const reminder = draftShape.extend({
  task: z.string().trim().min(1).max(500).regex(/^[^\r\n]+$/u),
  folder: z.string().trim().max(500).optional(),
  title: z.string().trim().max(100).regex(/^[^\r\n]*$/u).optional(),
});
export type ReminderDraft = z.infer<typeof reminder>;
const intent = z.strictObject({ workflowId: z.enum([...workflowIdSchema.options, "clarify"]) });

// A routing hint names an intent, never a registered resource or executable payload.
export const localIntents = ["explain_or_advise","write_code","create_files","files","projects.list","software.list","open_project","environment.platform","ags.hosts","check_ags_health","saved_preferences","other_local","note_create","note_delete","note_rename","clarify"] as const;
const lookup = z.strictObject({ intent: z.enum(["note_lookup", "code_lookup", "files"]), query: z.string() });
const edit = z.strictObject({ intent: z.literal("note_edit"), title: z.string(), section: z.string(), shorten: z.boolean() });
const move = z.strictObject({ intent: z.literal("note_move"), title: z.string(), destination: z.string() });
// Select presentation only after committing to the offline conversational
// route. Do not add competing subject-specific routes to global selection.
const [conversation, ...otherIntents] = localIntents;
const explanation = z.strictObject({ intent: z.literal(conversation), style: z.enum(["concept", "conversation"]) });
const freshLocal = z.union([explanation, z.strictObject({ intent: z.enum(otherIntents.filter((intent) => intent !== "files")) }), edit, move, lookup]);
const local = z.union([freshLocal, edit.omit({ section: true, shorten: true }), explanation.omit({ style: true }), z.strictObject({ intent: z.literal("files") })]);
const rotate = z.strictObject({ intent: z.literal("rotate_image"), degrees: z.number().min(-360).max(360) });
export type LocalIntent = z.infer<typeof local> | z.infer<typeof rotate>;

// Only offer a transform for a single image on a new turn. Other uploads
// retain the ordinary workflow classifier and cannot supply tool arguments.
export function imageRoutingSchema() {
  const wire = z.union([rotate, z.strictObject({ intent: workflowIdSchema })]);
  const outputJsonSchema = z.toJSONSchema(wire);
  delete outputJsonSchema.$schema;
  return {
    outputJsonSchema,
    outputSchema: z.union([wire, classification]).transform((value): RoutingResult => {
      if ("workflowId" in value) return { kind: "new", workflowId: value.workflowId };
      if (value.intent === "rotate_image") return value;
      return { kind: "new", workflowId: value.intent };
    }),
  };
}
const semanticReminder = draftShape.omit({ workflowId: true });
const reminderIntent = z.strictObject({ intent: z.literal("reminder"), ...semanticReminder.shape });
const webIntent = z.strictObject({ intent: z.literal("public_web"), ...searchShape.omit({ workflowId: true }).shape });
// Avoid the ambiguous "answer" choice in new model requests. Previously
// recorded answers still decode through the original schema.
const webChoice = webIntent.extend({ format: z.enum(["facts", "links", "in_depth_analysis"]) });

/** A repository name alone is not a request to search it. Defer non-code
 * tasks to the normal classifier with full conversation context. */
export function projectLookupSchema() {
  const outputSchema = z.union([
    z.strictObject({ intent: z.literal("code_lookup"), query: z.string() }),
    z.strictObject({ intent: z.literal("other_local") }),
  ]);
  return { outputSchema, outputJsonSchema: z.toJSONSchema(outputSchema) as Record<string, unknown> };
}

export function intentInstructions(date?: string): string {
  const intents = [...localIntents, "note_edit", "note_move", "note_lookup", "code_lookup", ...(date ? ["public_web"] : []), "reminder"];
  return [
    "Classify request. Previous supplies context only.",
    date ? "Explanations offline. public_web ONLY explicit web or fresh public facts. Resolve topic and year." : "Use local sources only.",
    "Local data stays local. The list intents enumerate registrations. Inspecting the metadata, version or folder of a registered tool, host or project uses other_local. Only use code_lookup to locate or explain implementation in source files. Qualified local file paths are never public_web. Use write_code to generate, revise or debug standalone code in the answer. Use code_lookup to inspect existing project code, and create_files to save files. For code_lookup and files: query = likely implementation module names as space-separated English keywords. Translate the requested behavior to software terminology. Exclude the project name. For reading notes use note_lookup with the distinctive subject or title only, including version numbers. Omit instructions and question words from queries. Remember preferences = saved_preferences. Note changes only for vault notes. Copy title verbatim. For note_edit copy the requested section heading separately, or use an empty string for a whole note. Set shorten=true for any request to reduce length or increase concision, even alongside other edits. Otherwise set shorten=false. Clarify if no action specified. For reminders keep timing verbatim, omit implicit folder/title.",
    "Intents: " + intents.join(", ") + "." + (date ? " Today is " + date + "." : ""),
  ].join("\n");
}

function freshIntents(canSearch: boolean) {
  const variants = [...freshLocal.options, ...(canSearch ? [webChoice] : []), reminderIntent] as const;
  const shape = z.union(variants);
  const schema = z.toJSONSchema(shape);
  delete schema.$schema;
  return schema;
}

export function routingOutputSchema(hasPending: boolean, allowDraft = true, allowSearch = false, pending?: { id: string; revision: number }, options?: string[]): {
  outputSchema: z.ZodType<RoutingResult>;
  outputJsonSchema: Record<string, unknown>;
} {
  const canSearch = allowSearch && allowDraft && !hasPending;
  if (allowDraft && !hasPending) {
    // The decoder only sees the intent vocabulary. Retain legacy forms for existing integrations and replay.
    const wire = canSearch ? z.union([intent, reminder, searchDraft]) : z.union([intent, reminder]);
    const parsed = z.union([local, reminderIntent.transform(({ intent: _, ...data }) => ({ workflowId: "reminder" as const, ...data })).pipe(reminder),
      ...(canSearch ? [z.union([webChoice, webIntent]).transform(({ intent: _, format, ...data }) => ({
        workflowId: "commander" as const, ...data, format: format === "in_depth_analysis" ? "answer" as const : format,
      })).pipe(searchDraft)] : []), wire]);
    const compatible = parsed.transform((decision): RoutingResult => {
      if (!("workflowId" in decision) || decision.workflowId === "reminder" || "query" in decision)
        return decision;
      if (decision.workflowId === "clarify") return { kind: "clarify", question: "What would you like me to do?" };
      return { kind: "new", workflowId: decision.workflowId };
    });
    return { outputSchema: compatible, outputJsonSchema: freshIntents(canSearch) };
  }
  if (pending && hasPending && options?.length) {
    const choice = z.strictObject({ choice: z.enum([...options, "clarify", "cancel", "suspend", ...workflowIdSchema.options]) });
    const outputJsonSchema = z.toJSONSchema(choice);
    delete outputJsonSchema.$schema;
    return { outputJsonSchema, outputSchema: choice.transform(({ choice }): RoutingResult => {
      const target = { executionId: pending.id, expectedRevision: pending.revision };
      if (options.includes(choice)) return { kind: "resume", ...target, answer: choice };
      if (choice === "cancel" || choice === "suspend") return { kind: choice, ...target };
      if (choice === "clarify") return { kind: "clarify", question: "Which of the offered options should I use?" };
      return { kind: "new", workflowId: workflowIdSchema.parse(choice) };
    }) };
  }
  if (pending && hasPending) {
    // The model chooses a disposition. Identity, revision and answer all come from the authenticated branch.
    const choice = z.strictObject({ intent: z.enum(["answer_pending", "cancel", "suspend", ...workflowIdSchema.options]) });
    const outputJsonSchema = z.toJSONSchema(choice);
    delete outputJsonSchema.$schema;
    const outputSchema = z.union([choice, withPending]).transform((value): RoutingResult => {
      if (!("intent" in value)) return "workflowId" in value ? { kind: "new", workflowId: value.workflowId } : value;
      if (value.intent === "answer_pending" || value.intent === "cancel" || value.intent === "suspend")
        return { kind: value.intent === "answer_pending" ? "resume" : value.intent,
          executionId: pending.id, expectedRevision: pending.revision };
      return { kind: "new", workflowId: value.intent };
    });
    return { outputSchema, outputJsonSchema };
  }
  const wire = hasPending ? withPending : classification;
  const outputJsonSchema = z.toJSONSchema(wire);
  delete outputJsonSchema.$schema;
  const outputSchema = wire.transform((decision): RoutingResult =>
    "workflowId" in decision ? { kind: "new", workflowId: decision.workflowId } : decision);
  return { outputSchema, outputJsonSchema };
}

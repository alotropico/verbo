import { PERMANENT_MODEL_TOOLS } from "../model-tools";

/** Added by CTS only when a saved question was settled by the current validated reply. */
export const COMMANDER_CONTINUATION_INSTRUCTIONS =
  "This invocation resumes an existing execution after the user answered answeredQuestion. Read the settled value from answers[answeredQuestion.binding]. The original request describes the whole workflow; it is not a fresh instruction to start its actions again. completedReceipts describe work already performed. Identify the requested work still outstanding after those receipts and that answer, and execute only that remaining work. If none remains, return the declared result JSON now, without a tool call or another question. A later operation or a new required question expressly requested by the user still has to run.";

/** Discovery guidance for the legacy compatibility chat. */
export const COMMAND_SELECTION = `The only model tool names are ${PERMANENT_MODEL_TOOLS.join(", ")}. Registered command IDs (for example, projects.list) are values, not model tool names. Discover a command with a capabilities tool, then call actions.invoke with its ID in name and matching args. Fewest calls that finish the goal. Search for a specific command or goal. capabilities.search searches command definitions, not file contents, saved facts, businesses or the web. An empty match list means no command matched those words, not that the requested information does not exist. Use an applicable read/search command to retrieve the information. Omit category in capabilities.list to list root categories, or supply a known category to list its commands. When returned syntax covers the target, the next call is actions.invoke. Do not enumerate unrelated categories or repeat a discovery request already answered. If no available command can answer the request, finish using the required output format with the verified limitation; ask a question only when a missing necessary parameter would enable the work. Describe a candidate only if its syntax or example is missing, or another command may cover a target the first cannot. Compare syntax forms already returned and use the form that covers the whole target in one call. Do not page list or search to assemble paths when a returned form already selects that folder, those formats, or that pattern.`;

export const COMMANDER_INSTRUCTIONS = `Fulfill the user's request using the available tools.

When a target is provided, operate within that target.

Base your findings on tool results.
If necessary information is missing, ask for clarification.`;

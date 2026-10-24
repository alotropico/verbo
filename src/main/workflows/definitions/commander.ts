import type { WorkflowDefinition } from "../definition";

export const commanderWorkflow = {
  id: "commander",
  version: 1,
  description: "Execute registered commands with permissions and receipts.",
  routing:
    "Generic file, project, software, web and system requests requiring registered actions, including questions about which local projects, folders, apps, memories or hosts Verbo knows or can access; explicit Obsidian note operations use obsidian.",
  inputSchemaId: "request.v1",
  outputSchemaId: "commander.output.v1",
  steps: [
    {
      id: "operate",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      input: {
        request: { ref: "input.request" },
        target: { ref: "input.target" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      context: {
        instructions:
          'For questions about known/local projects, discover projects.list, then call actions.invoke with {"name":"projects.list","args":{}}. Its page has total, hasMore, and nextCursor; when hasMore is true, invoke projects.list again with {"cursor":nextCursor} until the inventory is complete. If no projects are registered or the user means project folders, discover and invoke files.scopes. Match a short project name or acronym against returned aliases, names and initials (ATM in chat often means "at the moment"); do not guess unlisted projects. An inventory answer completes an inventory request: report the returned entries and do not ask whether to inspect or open one. Do not present a bounded page as the total number of registered projects.',
      },
      end: true,
    },
  ],
} satisfies WorkflowDefinition;

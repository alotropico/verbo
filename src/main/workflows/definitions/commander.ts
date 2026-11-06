import type { WorkflowDefinition } from "../definition";

export const commanderWorkflowV1: WorkflowDefinition = {
  id: "commander",
  version: 1,
  description: "Execute registered commands with permissions and receipts.",
  routing:
    "Generic file, project, software, and system requests requiring registered actions, including questions about which local projects, folders, apps, memories or hosts Verbo knows or can access; explicit Obsidian note operations use obsidian.",
  inputSchemaId: "request.v1",
  outputSchemaId: "commander.output.v1",
  steps: [
    {
      id: "operate",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      capabilities: {
        mode: "limit",
        modules: [
          "environment",
          "files",
          "projects",
          "software",
          "ags",
          "memory",
        ],
      },
      input: {
        request: { ref: "input.request" },
        target: { ref: "input.target" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      context: {
        instructions:
          'For questions about known/local projects, discover projects.list, then call actions.invoke with {"name":"projects.list","args":{}}. Its page object has total, hasMore, and nextCursor; when page.hasMore is true, invoke projects.list again with {"cursor":page.nextCursor} until the inventory is complete. If no projects are registered or the user means project folders, discover and invoke files.scopes. Match a short project name or acronym against returned aliases, names and initials (ATM in chat often means "at the moment"); do not guess unlisted projects. An inventory answer completes an inventory request: report the returned entries and do not ask whether to inspect or open one. Do not present a bounded page as the total number of registered projects.',
      },
      end: true,
    },
  ],
};

export const commanderWorkflowV2: WorkflowDefinition = {
  id: "commander",
  version: 2,
  description:
    "Execute registered commands with permissions, receipts, and optional web search.",
  routing:
    "Generic file, project, software, and system requests requiring registered actions, including web searches, search result lists, or questions about which local projects, folders, apps, memories or hosts Verbo knows or can access; explicit Obsidian note operations use obsidian.",
  inputSchemaId: "request.v1",
  outputSchemaId: "commander.output.v1",
  steps: [
    {
      id: "operate",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      capabilities: {
        mode: "limit",
        modules: [
          "environment",
          "files",
          "projects",
          "software",
          "ags",
          "memory",
          "web",
        ],
      },
      input: {
        request: { ref: "input.request" },
        target: { ref: "input.target" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      context: {
        instructions:
          'Act on the request: when it names a registered project, folder, application, file or action, discover the matching command and call it with actions.invoke. Never say a command is unavailable, and never ask for information the request already contains; ask a question only for a missing necessary argument reported by a command, or when the user expressly requests that question after an action. A user-requested required question is still outstanding after the action succeeds: return it in question without repeating the action. A result that requires confirmation ends the step: report that approval is needed and do not ask whether to continue. For web search requests, discover and invoke web.search with {"query": "..."}. When hasMore is true and more results are requested, invoke web.next with {"cursor": nextCursor}. For questions about known/local projects, discover projects.list, then call actions.invoke with {"name":"projects.list","args":{}}. Its page object has total, hasMore, and nextCursor; when page.hasMore is true, invoke projects.list again with {"cursor":page.nextCursor} until the inventory is complete. If no projects are registered or the user means project folders, discover and invoke files.scopes. Match a short project name or acronym against returned aliases, names and initials (ATM in chat often means "at the moment"); do not guess unlisted projects. An inventory answer completes an inventory request: report the returned entries and do not ask whether to inspect or open one. Do not present a bounded page as the total number of registered projects.',
      },
      end: true,
    },
  ],
};

export const commanderWorkflow = commanderWorkflowV2;

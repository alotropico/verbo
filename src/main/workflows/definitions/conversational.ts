import type { WorkflowDefinition } from "../definition";

export const conversationalWorkflowV1: WorkflowDefinition = {
  id: "conversational",
  version: 1,
  description: "Direct conversation and explanations without external actions.",
  routing:
    "General-knowledge questions, discussion, explanation, brainstorming and standalone prose. A mention of an app alone is not a request to operate it. Questions about the user's local projects, folders or registered items are commander.",
  inputSchemaId: "request.v1",
  outputSchemaId: "conversation.v1",
  steps: [
    {
      id: "reply",
      type: "agent",
      agentId: "conversational",
      modelProfileId: "conversational",
      input: { request: { ref: "input.request" } },
      inputSchemaId: "request.v1",
      outputSchemaId: "conversation.v1",
      end: true,
    },
  ],
};

export const CONVERSATION_ASSESS_INSTRUCTIONS = `Classify whether answering the user's conversational request requires external factual grounding.
direct -> General knowledge, greetings, casual conversation, explanations from training, or standalone creative writing.
web -> Questions about recent news, current web information, documentation or external factual lookup, when the user has not requested a saved local source.
local -> Questions requiring reading local files, saved memories, notes, Obsidian vaults or workspace paths. A question about restaurants or any other topic in a vault requires searching that vault's contents, not the web or command definitions. A reference to the user's vault identifies an Obsidian source even without an exact note path.
clarify -> The user's conversational intent is genuinely ambiguous or missing essential information.`;

export const conversationalWorkflowV2: WorkflowDefinition = {
  id: "conversational",
  version: 2,
  description: "Direct or grounded conversation using verified local or web knowledge.",
  routing:
    "General-knowledge questions, discussion, explanation, brainstorming, standalone prose, or questions needing verified current/local facts. Operational changes to files or system use commander.",
  inputSchemaId: "request.v1",
  outputSchemaId: "conversation.v1",
  steps: [
    {
      id: "assess",
      type: "decide",
      modelProfileId: "decision",
      choices: ["direct", "local", "web", "clarify"],
      context: { instructions: CONVERSATION_ASSESS_INSTRUCTIONS },
      input: { request: { ref: "input.request" } },
      inputSchemaId: "request.v1",
      outputSchemaId: "conversation.assess.v1",
    },
    {
      id: "route",
      type: "branch",
      value: { ref: "steps.assess.output.value" },
      exhaustive: true,
      cases: [
        { when: "direct", goto: "direct-reply" },
        { when: "local", goto: "local-lookup" },
        { when: "web", goto: "web-lookup" },
        { when: "clarify", goto: "clarify-reply" },
      ],
    },
    {
      id: "direct-reply",
      type: "agent",
      agentId: "conversational",
      modelProfileId: "conversational",
      input: { request: { ref: "input.request" } },
      inputSchemaId: "request.v1",
      outputSchemaId: "conversation.v1",
      end: true,
    },
    {
      id: "local-lookup",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          'Read-only local lookup. For a topic inside an Obsidian vault, use the selected vault as the source. If its identity is not supplied, discover files.scopes and call actions.invoke with name="files.scopes", args={}; select the named vault or the sole entry with kind=obsidian, and ask only if several vaults remain ambiguous. Discover the search command with capabilities.search query="files.search", then call the actions.invoke tool with {"name":"files.search","args":{"root":"<selected vault root>","mode":"content","query":"<requested topic>"}}. files.search is a command ID, never a tool name. Text matching is literal: use a short topic keyword such as restaurant for restaurants, not the whole question. If a search has no matches, try one shorter stem or singular keyword before concluding that the vault has no relevant notes. capabilities.search finds command definitions, not note contents. Read matching notes through actions.invoke with name="files.read" or "obsidian.read" as needed. Page through actions.invoke with name="files.next" and args containing only {"cursor":"<nextCursor>"} when more results are needed. Do not copy the original search filters into files.next. Once the needed evidence has been gathered, return the declared lookup output; do not rerun a search whose pages you already retrieved. Do not enumerate unrelated command categories or substitute web search for a requested vault source. If the requested facts cannot be retrieved, finish the declared lookup output without inventing facts. Do not mutate files.',
      },
      input: {
        request: { ref: "input.request" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "lookup.output.v1",
      capabilities: {
        mode: "replace",
        actions: [
          "files.read",
          "files.scopes",
          "files.search",
          "files.list",
          "files.next",
          "obsidian.read",
          "memory.get",
          "memory.list",
          "environment.paths",
          "environment.platform",
          "projects.list",
        ],
      },
    },
    {
      id: "local-synthesize",
      type: "agent",
      agentId: "conversational",
      modelProfileId: "synthesis",
      context: {
        instructions: "Synthesize a clear, helpful response to the user's request based on the verified local findings. If the findings only describe lookup limitations, explain those limitations without inventing an answer. You have no tools.",
      },
      input: {
        request: { ref: "input.request" },
        findings: { ref: "steps.local-lookup.output.findings" },
        receiptIds: { ref: "steps.local-lookup.output.receiptIds" },
      },
      inputSchemaId: "synthesize.input.v1",
      outputSchemaId: "conversation.v1",
      end: true,
    },
    {
      id: "web-lookup",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "Search the web by calling the actions.invoke tool with name web.search and args {query} (and, only if more results are needed, name web.next with the returned cursor). To read an official documentation page returned by web.search, call actions.invoke with name web.read and args {url} using a result URL exactly as returned. web.search, web.next and web.read are commands, not tools of their own. Return findings summarizing the factual evidence with URLs.",
      },
      input: {
        request: { ref: "input.request" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "lookup.output.v1",
      capabilities: {
        mode: "replace",
        modules: ["web"],
        actions: ["web.search", "web.next", "web.read"],
      },
    },
    {
      id: "web-synthesize",
      type: "agent",
      agentId: "conversational",
      modelProfileId: "synthesis",
      context: {
        instructions:
          "Synthesize a clear, helpful response to the user's request using the verified web findings. Include URLs from the search results as sources. You have no tools.",
      },
      input: {
        request: { ref: "input.request" },
        findings: { ref: "steps.web-lookup.output.findings" },
        receiptIds: { ref: "steps.web-lookup.output.receiptIds" },
      },
      inputSchemaId: "synthesize.input.v1",
      outputSchemaId: "conversation.v1",
      end: true,
    },
    {
      id: "clarify-reply",
      type: "agent",
      agentId: "conversational",
      modelProfileId: "conversational",
      context: {
        instructions: "Ask a polite clarifying question to determine what specific information or topic the user wants to discuss.",
      },
      input: { request: { ref: "input.request" } },
      inputSchemaId: "request.v1",
      outputSchemaId: "conversation.v1",
      end: true,
    },
  ],
};

export const conversationalWorkflow = conversationalWorkflowV2;

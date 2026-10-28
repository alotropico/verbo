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
web -> Questions about recent news, current web information, documentation or external factual lookup.
local -> Questions requiring reading specific local file contents, notes or workspace paths to answer.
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
          "Read-only local lookup. Discover and invoke read-only commands (files.read, files.search, obsidian.read, memory.get) to gather facts. Do not mutate files.",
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
          "files.search",
          "files.list",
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
        instructions: "Synthesize a clear, helpful response to the user's request based on the verified local findings. You have no tools.",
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
          "Search the web by calling the actions.invoke tool with name web.search and args {query} (and, only if more results are needed, name web.next with the returned cursor). web.search and web.next are commands, not tools of their own. Return findings summarizing the factual evidence with URLs.",
      },
      input: {
        request: { ref: "input.request" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "lookup.output.v1",
      capabilities: {
        mode: "replace",
        modules: ["web"],
        actions: ["web.search", "web.next"],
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

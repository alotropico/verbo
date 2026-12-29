import type { WorkflowDefinition } from "../definition";

const request = { ref: "input.request" };
const target = { ref: "input.target" };
export const OBSIDIAN_OPERATION_INSTRUCTIONS = `Classify the requested operation only. Selecting a value executes nothing and needs no note path or permission confirmation.
Create/new/save a note -> {"kind":"selected","value":"write"}
Rewrite/revise/change an existing note body -> {"kind":"selected","value":"edit"}
Move a note to another folder -> {"kind":"selected","value":"move"}
Rename a note -> {"kind":"selected","value":"rename"}
Delete/remove/trash a note -> {"kind":"selected","value":"delete"}
Explain or discuss Obsidian without an operation -> {"kind":"cannot_classify","question":"Which note operation do you want?"}
Missing note identity/content is handled by the selected operational step, not this classification. Return the selected operation even if those parameters are missing.`;
export const obsidianWorkflow: WorkflowDefinition = {
  id: "obsidian",
  version: 1,
  description: "Create, edit, move, rename or delete notes in an explicitly resolved Obsidian vault.",
  routing:
    "Create, edit, move, rename or delete Obsidian notes in configured vaults. Read-only questions and content searches within a vault use conversational local lookup. Choose a named vault, the sole vault, or clarify among several. Never use a generic default for a vault request.",
  inputSchemaId: "request.v1",
  outputSchemaId: "commander.output.v1",
  steps: [
    {
      id: "operation",
      type: "decide",
      modelProfileId: "decision",
      choices: ["write", "edit", "move", "rename", "delete"],
      context: { instructions: OBSIDIAN_OPERATION_INSTRUCTIONS },
      input: { request, target },
      inputSchemaId: "request.v1",
      outputSchemaId: "obsidian.operation.v1",
    },
    {
      id: "route",
      type: "branch",
      value: { ref: "steps.operation.output.value" },
      exhaustive: true,
      cases: [
        { when: "write", goto: "write-body" },
        { when: "edit", goto: "read-existing" },
        { when: "move", goto: "move-note" },
        { when: "rename", goto: "rename-note" },
        { when: "delete", goto: "delete-note" },
      ],
    },
    {
      id: "write-body",
      type: "agent",
      agentId: "writer",
      modelProfileId: "writer",
      input: { request, target },
      inputSchemaId: "writer.input.v1",
      outputSchemaId: "writer.output.v1",
    },
    {
      id: "save-new",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          'The host resolved note placement and template policy, and prepared the exact body in contentRef. Call actions.invoke with name="obsidian.create" and args containing the selected vault and supplied path and contentRef exactly. Never substitute a root path or different body. Omit inline content. The host obtains approval. If required data is absent, ask only for that missing choice.',
      },
      input: {
        request,
        target,
        contentRef: { ref: "steps.write-body.output.contentRef" },
        path: { ref: "steps.write-body.output.path" },
        notePolicy: { ref: "steps.write-body.output.notePolicy" },
        operation: "write",
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.create", "obsidian.read"],
      },
      end: true,
    },
    {
      id: "read-existing",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "This step only reads the exact original note using obsidian.read. After a successful read, return receiptIds without a question. Writer receives the retained body through contentRef in the next step; do not ask the user to provide text already retained by a successful read. Do not edit in this step.",
      },
      input: { request, target, operation: "read" },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.read"],
      },
    },
    {
      id: "edit-body",
      type: "agent",
      agentId: "writer",
      modelProfileId: "writer",
      input: {
        request,
        target,
        sourceRef: { ref: "steps.read-existing.output.contentRef" },
        revision: { ref: "steps.read-existing.output.revision" },
        path: { ref: "steps.read-existing.output.path" },
      },
      inputSchemaId: "writer.input.v1",
      outputSchemaId: "writer.output.v1",
    },
    {
      id: "save-edit",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "The original note was already read and the writer has composed the edit. Save that prepared edit using actions.invoke with name obsidian.edit and args containing vault, path, revision, and contentRef, copying the supplied values exactly. Discover its syntax if needed. Use the supplied contentRef rather than composing a new content field. Do not read or rewrite the note again in this save step. Do not ask the user to confirm; the host obtains approval before effects. After the edit succeeds, return its receipt ID without a question.",
      },
      input: {
        request,
        target,
        operation: "edit",
        contentRef: { ref: "steps.edit-body.output.contentRef" },
        revision: { ref: "steps.read-existing.output.revision" },
        path: { ref: "steps.read-existing.output.path" },
      },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.edit", "obsidian.read"],
      },
      end: true,
    },
    {
      id: "move-note",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "The request already names the note and its destination: your first action is to call actions.invoke with the matching obsidian command now (use capabilities.search if unsure of its name); never answer or decline without calling it. Do not ask the user to confirm; the host asks for approval itself when it is required. Ask only if a required parameter is genuinely missing.",
      },
      input: { request, target, operation: "move" },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.move", "obsidian.read"],
      },
      end: true,
    },
    {
      id: "rename-note",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "The request already names the note and its destination: your first action is to call actions.invoke with the matching obsidian command now (use capabilities.search if unsure of its name); never answer or decline without calling it. Do not ask the user to confirm; the host asks for approval itself when it is required. Ask only if a required parameter is genuinely missing.",
      },
      input: { request, target, operation: "rename" },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.rename", "obsidian.read"],
      },
      end: true,
    },
    {
      id: "delete-note",
      type: "agent",
      agentId: "commander",
      modelProfileId: "commander",
      context: {
        instructions:
          "The request already names the note and its destination: your first action is to call actions.invoke with the matching obsidian command now (use capabilities.search if unsure of its name); never answer or decline without calling it. Do not ask the user to confirm; the host asks for approval itself when it is required. Ask only if a required parameter is genuinely missing.",
      },
      input: { request, target, operation: "delete" },
      inputSchemaId: "commander.input.v1",
      outputSchemaId: "commander.output.v1",
      capabilities: {
        mode: "replace",
        actions: ["obsidian.delete", "obsidian.read"],
      },
      end: true,
    },
  ],
} satisfies WorkflowDefinition;

// V1 executions retain their original grants and hash. Only the host can supply
// the single files.create command for a declared note with missing parents.
export const obsidianWorkflowV2: WorkflowDefinition = {
  ...obsidianWorkflow,
  version: 2,
  steps: obsidianWorkflow.steps.map((step) => step.id === "save-new" && step.type === "agent" ? {
    ...step,
    capabilities: { mode: "replace", actions: ["obsidian.create", "obsidian.read", "files.create"] },
  } : step),
};

export const obsidianWorkflowV3: WorkflowDefinition = {
  ...obsidianWorkflowV2,
  version: 3,
  steps: [
    ...obsidianWorkflowV2.steps.map((step): WorkflowDefinition["steps"][number] => {
      if (step.type === "decide" && step.id === "operation")
        return { ...step, choices: [...step.choices, "lookup"], outputSchemaId: "obsidian.operation.v3" };
      if (step.type === "branch" && step.id === "route")
        return { ...step, cases: [...step.cases, { when: "lookup", goto: "entity-lookup" }] };
      return step;
    }),
    {
      id: "entity-lookup", type: "agent", agentId: "commander", modelProfileId: "commander",
      input: { request, target }, inputSchemaId: "request.v1", outputSchemaId: "commander.output.v1",
      capabilities: { mode: "replace", actions: ["files.search"] }, end: true,
    },
  ],
};

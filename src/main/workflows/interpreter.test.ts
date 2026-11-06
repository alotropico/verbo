import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { interpretWorkflow } from "./interpreter";
import { createWorkflowRegistry } from "./registry";
import { createSchemaRegistry } from "./schemas";
import { validateWorkflow } from "./validate";
import type { WorkflowDefinition, WorkflowStep } from "./definition";

describe("workflow transitions", () => {
  it("retains a host-classified execution failure without treating it as malformed step output", async () => {
    const registry = createWorkflowRegistry();
    const failure = new Error("Provider decoder failed");
    const state = await interpretWorkflow({
      definition: registry.get("commander"),
      schemas: registry.schemas,
      parameters: { request: "Report the platform.", target: null },
      run: async () => {
        throw failure;
      },
      classifyFailure: (error: unknown) =>
        error === failure
          ? { status: "failed" as const, code: "model_tool_call_parse", summary: "The provider could not decode a tool call." }
          : undefined,
      settle: () => undefined,
    });
    expect(state.result).toMatchObject({ status: "failed", code: "model_tool_call_parse" });
  });
  it.each([
    ["write", ["operation", "write-body", "save-new"]],
    ["edit", ["operation", "read-existing", "edit-body", "save-edit"]],
    ["move", ["operation", "move-note"]],
    ["rename", ["operation", "rename-note"]],
    ["delete", ["operation", "delete-note"]],
  ])("executes only the %s route and ends before the following actions", async (choice, expected) => {
    const registry = createWorkflowRegistry();
    const order: string[] = [];
    const settled: string[] = [];
    const onBranch = vi.fn();
    const final = await interpretWorkflow({
      definition: registry.get("obsidian"),
      schemas: registry.schemas,
      parameters: { request: "Operate", target: "vault" },
      onBranch,
      run: async (step, bound) => {
        order.push(step.id);
        if (step.id !== "operation")
          expect(settled.at(-1)).toBe(
            step.id === "write-body" || step.id === "read-existing" || step.id.endsWith("note") ? "route" : expected[order.length - 2],
          );
        if (step.type === "decide") return { status: "succeeded", output: { value: choice } };
        if (step.agentId === "writer")
          return {
            status: "succeeded",
            output: {
              contentRef: "new-body-ref",
              ...(step.id === "write-body"
                ? {
                    path: "same.md",
                    notePolicy: { folder: "", templateId: "builtin:note-v1", templateHash: "a".repeat(64), literal: false },
                  }
                : {}),
            },
          };
        if (step.id === "save-edit")
          expect(bound).toMatchObject({
            path: "same.md",
            revision: "original-revision",
            contentRef: "new-body-ref",
          });
        return {
          status: "succeeded",
          output: {
            findings: [],
            receiptIds: [],
            path: "same.md",
            revision: "original-revision",
            contentRef: "source-content",
          },
        };
      },
      settle: (step) => {
        settled.push(step.id);
      },
    });
    expect(order).toEqual(expected);
    expect(final.status).toBe("completed");
    expect(onBranch).toHaveBeenCalledWith({
      stepId: "route",
      source: "steps.operation.output.value",
      value: choice,
      matched: true,
      nextStepId: expected[1],
    });
  });

  it("cannot fall through into effects after an invalid decision, failed or unsupported step", async () => {
    const registry = createWorkflowRegistry();
    const run = vi.fn(async () => ({
      status: "succeeded" as const,
      output: { value: "unknown" },
    }));
    const final = await interpretWorkflow({
      definition: registry.get("obsidian"),
      schemas: registry.schemas,
      parameters: { request: "unclear", target: null },
      run,
      settle: () => undefined,
    });
    expect(final.status).toBe("failed");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reserves referenced workflows explicitly instead of invoking a runner", async () => {
    const registry = createWorkflowRegistry();
    const definition: WorkflowDefinition = {
      id: "parent",
      version: 1,
      description: "Parent",
      routing: "Parent",
      inputSchemaId: "request.v1",
      outputSchemaId: "conversation.v1",
      steps: [
        {
          id: "child",
          type: "workflow",
          workflowId: "conversational",
          version: 1,
          input: { request: { ref: "input.request" } },
          inputSchemaId: "request.v1",
          outputSchemaId: "conversation.v1",
          end: true,
        },
      ],
    };
    const run = vi.fn();
    const validated = validateWorkflow(definition, {
      schemas: registry.schemas,
      workflow: (id, version) => registry.get(id, version),
    });
    const result = await interpretWorkflow({
      definition: validated,
      schemas: registry.schemas,
      parameters: { request: "Hi" },
      run,
      settle: () => undefined,
    });
    expect(result.result).toMatchObject({
      status: "not_supported",
      code: "nested_workflow_reserved",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("allows intentional unmatched finite fallthrough and stops at a pending question", async () => {
    const schemas = createSchemaRegistry({
      "choice.v1": z.object({ value: z.enum(["a", "b"]) }),
    });
    const registry = createWorkflowRegistry();
    const reply = registry.get("conversational", 1).steps[0]!;
    const definition: WorkflowDefinition = {
      ...registry.get("conversational"),
      steps: [
        {
          id: "choice",
          type: "decide",
          choices: ["a", "b"],
          modelProfileId: "decision",
          input: { request: { ref: "input.request" } },
          inputSchemaId: "request.v1",
          outputSchemaId: "choice.v1",
        },
        {
          id: "branch",
          type: "branch",
          value: { ref: "steps.choice.output.value" },
          cases: [{ when: "a", goto: "last" }],
          exhaustive: false,
        },
        { ...reply, id: "fallthrough" },
        { ...reply, id: "last" },
      ],
    };
    validateWorkflow(definition, { schemas });
    const order: string[] = [];
    const onBranch = vi.fn(() => {
      throw new Error("Diagnostic observer failed");
    });
    const result = await interpretWorkflow({
      definition,
      schemas,
      parameters: { request: "Hi" },
      onBranch,
      run: async (step) => {
        order.push(step.id);
        if (step.type === "decide") return { status: "succeeded", output: { value: "b" } };
        return {
          status: "awaiting_input",
          question: {
            text: "Which?",
            required: true,
            expected: { type: "enum", values: ["a", "b"] },
            binding: "choice",
          },
        };
      },
      settle: () => undefined,
    });
    expect(order).toEqual(["choice", "fallthrough"]);
    expect(result.status).toBe("awaiting_input");
    expect(onBranch).toHaveBeenCalledWith({
      stepId: "branch",
      source: "steps.choice.output.value",
      value: "b",
      matched: false,
      nextStepId: "fallthrough",
    });
  });

  it("supports terminal branch case with end: true", async () => {
    const schemas = createSchemaRegistry({
      "choice.v1": z.object({ value: z.enum(["terminate", "continue"]) }),
    });
    const registry = createWorkflowRegistry();
    const reply = registry.get("conversational", 1).steps[0]!;
    const definition: WorkflowDefinition = {
      ...registry.get("conversational"),
      steps: [
        {
          id: "choice",
          type: "decide",
          choices: ["terminate", "continue"],
          modelProfileId: "decision",
          input: { request: { ref: "input.request" } },
          inputSchemaId: "request.v1",
          outputSchemaId: "choice.v1",
        },
        {
          id: "branch",
          type: "branch",
          value: { ref: "steps.choice.output.value" },
          cases: [
            { when: "terminate", end: true },
            { when: "continue", goto: "proceed" },
          ],
          exhaustive: true,
        },
        { ...reply, id: "proceed", end: true } as WorkflowStep,
      ],
    };
    validateWorkflow(definition, { schemas });
    const order: string[] = [];
    const onBranch = vi.fn();
    const result = await interpretWorkflow({
      definition,
      schemas,
      parameters: { request: "Hi" },
      onBranch,
      run: async (step) => {
        order.push(step.id);
        return { status: "succeeded", output: { value: "terminate" } };
      },
      settle: () => undefined,
    });
    expect(order).toEqual(["choice"]);
    expect(result.status).toBe("completed");
    expect(onBranch).toHaveBeenCalledWith({
      stepId: "branch",
      source: "steps.choice.output.value",
      value: "terminate",
      matched: true,
      nextStepId: null,
    });
  });
});

import type { z } from "zod";
import type { AgentId } from "../../shared/workflows";
import type { ActionResult } from "../../shared/action-contract";
import type { InvocationPolicy } from "../agents/policy";
import type { ContextMessage } from "../runtime/context-builder";
import { invokeAgent } from "../agents/invoke";
import type { PreparedPackage } from "../agents/preparation";

type LegacyInvoke<T> = Omit<Parameters<typeof invokeAgent<T>>[0], "prepared"> & {
  agentId: AgentId;
  modelProfileId: string;
  cts: { instructions: string; policy: InvocationPolicy };
  value: unknown;
  outputSchema: z.ZodType<T>;
  outputJsonSchema?: Record<string, unknown>;
  history?: ContextMessage[];
  images?: string[];
  renderValue?: (history: readonly ContextMessage[]) => unknown;
  terminalOutput?: (result: ActionResult) => T | undefined;
};

/** Test-only: assemble a prepared package for invocation-mechanics tests (budgets, repair, deadlines). */
export function preparedFromParts<T>(
  input: Pick<
    LegacyInvoke<T>,
    | "agentId"
    | "modelProfileId"
    | "cts"
    | "value"
    | "outputSchema"
    | "outputJsonSchema"
    | "history"
    | "images"
    | "renderValue"
    | "terminalOutput"
  >,
): PreparedPackage<T> {
  return {
    purpose:
      input.agentId === "decision"
        ? "decision"
        : input.agentId === "commander"
          ? "commander"
          : input.agentId === "writer"
            ? "writer"
            : "conversational",
    agentId: input.agentId,
    modelProfileId: input.modelProfileId,
    instructions: input.cts.instructions,
    task: input.value,
    policy: input.cts.policy,
    outputSchema: input.outputSchema,
    outputJsonSchema: input.outputJsonSchema,
    history: input.history ?? [],
    images: input.images,
    sources: [],
    renderValue: input.renderValue,
    terminalOutput: input.terminalOutput as PreparedPackage<T>["terminalOutput"],
  };
}

/** Test-only adapter for tests that still describe an invocation by its parts. */
export function invokeFromParts<T>(input: LegacyInvoke<T>): ReturnType<typeof invokeAgent<T>> {
  const { agentId, modelProfileId, cts, value, outputSchema, outputJsonSchema, history, images, renderValue, terminalOutput, ...rest } =
    input;
  return invokeAgent<T>({
    ...rest,
    prepared: preparedFromParts({
      agentId,
      modelProfileId,
      cts,
      value,
      outputSchema,
      outputJsonSchema,
      history,
      images,
      renderValue,
      terminalOutput,
    }),
  });
}

/** Test-only view over a prepared invocation for scripted `invoke` doubles. */
export function viewPrepared(input: { prepared: PreparedPackage<unknown> }): {
  agentId: PreparedPackage["agentId"];
  modelProfileId: string;
  value: unknown;
  history: ContextMessage[];
  cts: { instructions: string; policy: InvocationPolicy };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  outputSchema: z.ZodType<any>;
  prepared: PreparedPackage<unknown>;
} {
  const { prepared } = input;
  return {
    agentId: prepared.agentId,
    modelProfileId: prepared.modelProfileId,
    value: prepared.task,
    history: prepared.history,
    cts: { instructions: prepared.instructions, policy: prepared.policy },
    // Scripted doubles return whatever the step contract needs; the schema validates it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    outputSchema: prepared.outputSchema as z.ZodType<any>,
    prepared,
  };
}

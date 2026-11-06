import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_CHAT_SETTINGS } from "../../../shared/config";
import { commanderOutputSchema } from "../../workflows/schemas";
import { createRegistry } from "../../test-support/registry";
import { createRequestGate } from "../../runtime/request-gate";
import { createTurnBudget, invokeAgent } from "../invoke";
import { prepareInvocation } from "./prepare-invocation";
import { requestedReadQuestion, verifiesQuestionRead } from "./read-question";

const request =
  "Use files.read to read work:/document.txt and report its contents, then ask me a required yes/no question about whether to continue. After I answer yes, finish the same request without reading the file again.";
const readResult = {
  action: "files.read",
  status: "success" as const,
  receiptId: "read-receipt",
  summary: "Read lines 1-1.",
  activity: "read" as const,
  detail: JSON.stringify({ path: "work:/document.txt", mode: "text", startLine: 1, truncated: false, text: "A retained source fact." }),
};
const question = { text: "Proceed with the request?", required: true, binding: "proceed", expected: { type: "boolean" as const } };

describe("read then required question", () => {
  it("recognizes the dialogue boundary without assuming later operations completed", () => {
    expect(requestedReadQuestion(request)).toEqual({ path: "work:/document.txt", finishAfterAnswer: true });
    expect(
      requestedReadQuestion(
        request.replace("finish the same request without reading the file again", "copy the file to backup:/document.txt"),
      ),
    ).toEqual({ path: "work:/document.txt", finishAfterAnswer: false });
    expect(
      requestedReadQuestion(request.replace("After I answer yes,", "After I answer yes, use environment.platform and"))?.finishAfterAnswer,
    ).toBe(false);
    for (const text of [
      request.replace("required", "optional"),
      `Explain this example: ${request}`,
      request.replace("report its contents", "report its contents and delete it"),
      request.replace("report its contents", "report its contents and use environment.platform"),
      request.replace("report its contents", "read other:/file.md"),
    ])
      expect(requestedReadQuestion(text)).toBeUndefined();
    for (const result of [
      undefined,
      "invalid",
      { ...readResult, receiptId: undefined },
      { ...readResult, status: "error" },
      { ...readResult, detail: readResult.detail.replace('"truncated":false', '"truncated":true') },
      { ...readResult, detail: readResult.detail.replace("work:/", "other:/") },
    ])
      expect(verifiesQuestionRead("work:/document.txt", result)).toBe(false);
    expect(verifiesQuestionRead("work:/document.txt", readResult)).toBe(true);
    expect(verifiesQuestionRead("work:/document.txt", { ...readResult, receiptId: undefined }, "stored-owner-id")).toBe(true);
    expect(verifiesQuestionRead("work:/document.txt", readResult, "different-owner-id")).toBe(false);
  });

  it("requires model-generated contract output after the actual read and on the settled continuation", async () => {
    const read = vi.fn(() => readResult);
    const registry = createRegistry([
      {
        id: "files.read",
        kind: "read",
        approval: "none",
        description: "Read fixture",
        args: z.object({ path: z.string() }),
        example: { path: "work:/document.txt" },
        execute: read,
      },
    ]);
    const boundary = requestedReadQuestion(request)!;
    const prepared = prepareInvocation({
      purpose: "commander",
      value: { request },
      receipts: [],
      readQuestion: { ...boundary, answered: false },
    });
    let rounds = 0;
    const output = await invokeAgent({
      prepared,
      configured: DEFAULT_CHAT_SETTINGS,
      registry,
      context: { actor: "model", threadId: "phase-test" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
      model: async (_messages, _hooks, options) => {
        if (++rounds === 1) {
          expect(options.tools).toBe(true);
          return [
            {
              message: {
                tool_calls: ["work:/document.txt", "other:/never-read.txt"].map((path, index) => ({
                  id: `call-${index}`,
                  function: { name: "actions.invoke", arguments: { name: "files.read", args: { path } } },
                })),
              },
              done: true,
            },
          ];
        }
        expect(options.tools).toBe(false);
        expect(options.format?.required).toContain("question");
        return [{ message: { content: JSON.stringify({ findings: [], receiptIds: [readResult.receiptId], question }) }, done: true }];
      },
    });
    expect(commanderOutputSchema.parse(output.output).question).toEqual(question);
    expect(read).toHaveBeenCalledTimes(1);
    const resumed = prepareInvocation({
      purpose: "commander",
      value: { request },
      receipts: [{ id: readResult.receiptId, result: readResult }],
      readQuestion: { ...boundary, answered: true },
      answers: { proceed: true },
      answeredQuestion: question,
    });
    await invokeAgent({
      prepared: resumed,
      configured: DEFAULT_CHAT_SETTINGS,
      registry,
      context: { actor: "model", threadId: "phase-test" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
      model: async (_messages, _hooks, options) => {
        expect(options.tools).toBe(false);
        expect(options.format?.properties).not.toHaveProperty("question");
        return [{ message: { content: JSON.stringify({ findings: [], receiptIds: [readResult.receiptId] }) }, done: true }];
      },
    });
    expect(read).toHaveBeenCalledTimes(1);
    const remainingWork = prepareInvocation({
      purpose: "commander",
      value: { request },
      receipts: [{ id: readResult.receiptId, result: readResult }],
      readQuestion: { ...boundary, answered: true, finishAfterAnswer: false },
    });
    expect(remainingWork.finalization?.()).toBeUndefined();
  });
});

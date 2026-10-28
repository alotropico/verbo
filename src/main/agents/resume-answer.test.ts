import { describe, expect, it } from "vitest";
import type { ExecutionSummary } from "../../shared/workflows";
import { bindResumeAnswer } from "./routing";

const pending = (
  expected: ExecutionSummary["question"] extends infer Q ? (Q extends { expected: infer E } ? E : never) : never,
): ExecutionSummary[] => [
  {
    id: "11111111-1111-4111-8111-111111111111",
    workflowId: "commander",
    definitionVersion: 2,
    revision: 3,
    status: "awaiting_input",
    branchAnchorId: null,
    currentStepId: "operate",
    question: { text: "Continue?", required: true, expected, binding: "continue" },
  },
];
const resume = (answer?: boolean | string) =>
  ({
    kind: "resume",
    executionId: "11111111-1111-4111-8111-111111111111",
    expectedRevision: 3,
    ...(answer === undefined ? {} : { answer }),
  }) as const;

describe("resume answers are bound to the pending question's contract", () => {
  it("maps natural replies and omitted answers to a boolean without guessing", () => {
    const boolean = pending({ type: "boolean" });
    expect(bindResumeAnswer(resume(), "yes", boolean)).toMatchObject({ answer: true });
    expect(bindResumeAnswer(resume("Yes, please"), "yes please", boolean)).toMatchObject({ answer: "Yes, please" }); // not an exact affirmative: left for rejection
    expect(bindResumeAnswer(resume("yes"), "yes", boolean)).toMatchObject({ answer: true });
    expect(bindResumeAnswer(resume(), "No.", boolean)).toMatchObject({ answer: false });
    expect(bindResumeAnswer(resume(true), "whatever", boolean)).toMatchObject({ answer: true });
    expect(bindResumeAnswer(resume(), "maybe later", boolean)).not.toHaveProperty("answer");
  });
  it("canonicalizes enum answers, takes text answers only from the user's words, and ignores other decisions", () => {
    const choice = pending({ type: "enum", values: ["Atlas", "Verbo"] });
    expect(bindResumeAnswer(resume("verbo"), "verbo", choice)).toMatchObject({ answer: "Verbo" });
    expect(bindResumeAnswer(resume("other"), "other", choice)).toMatchObject({ answer: "other" });
    const text = pending({ type: "text", maxLength: 10 });
    expect(bindResumeAnswer(resume(), "Atlas", text)).toMatchObject({ answer: "Atlas" });
    expect(bindResumeAnswer(resume(), "x".repeat(50), text)).not.toHaveProperty("answer");
    expect(bindResumeAnswer({ kind: "new", workflowId: "commander" }, "yes", text)).toEqual({ kind: "new", workflowId: "commander" });
    expect(
      bindResumeAnswer({ ...resume(), executionId: "22222222-2222-4222-8222-222222222222" }, "yes", pending({ type: "boolean" })),
    ).not.toHaveProperty("answer");
  });
});

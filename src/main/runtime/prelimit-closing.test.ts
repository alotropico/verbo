import { expect, it } from "vitest";
import type { VerifiedOutcome } from "../../shared/workflows";
import { closingTask, validateClosingSelection, type ClosingSelection } from "./prelimit-closing";

const outcome: VerifiedOutcome = {
  version: 1,
  executionId: "execution",
  workflowId: "commander",
  requestMessageId: "request",
  status: "partial",
  findings: ["Read the fixture.", "Edited one item."],
  receiptIds: ["receipt"],
  uncertainReceiptIds: ["uncertain"],
  errors: [{ code: "prelimit_closed", summary: "Overall task completion was not established." }],
};
const selection = (): ClosingSelection => ({
  version: 1,
  snapshotId: closingTask(outcome)!.snapshotId,
  paragraphs: [
    { factId: "fact-1", wordingId: "recorded" },
    { factId: "fact-0", wordingId: "direct" },
  ],
});

it("admits only finite wording choices while backend status, errors and uncertain effects remain mandatory", () => {
  const text = validateClosingSelection(outcome, selection());
  expect(text).toContain("Some work completed; the remaining work needs attention.");
  expect(text).toContain("Recorded result: Edited one item.");
  expect(text).toContain("Overall task completion was not established.");
  expect(text).toContain("Some dispatched effects are uncertain");
  expect(text).not.toContain(outcome.executionId);
});

it("rejects omitted/duplicate/foreign facts, stale snapshots, invented wording and status fields", () => {
  const s = selection();
  for (const invalid of [
    { ...s, status: "completed" },
    { ...s, paragraphs: s.paragraphs.slice(1) },
    { ...s, paragraphs: [s.paragraphs[0], s.paragraphs[0]] },
    { ...s, snapshotId: "foreign" },
    { ...s, paragraphs: [{ factId: "foreign", wordingId: "direct" }, s.paragraphs[1]] },
    { ...s, paragraphs: [{ factId: "fact-1", wordingId: "Everything succeeded" }, s.paragraphs[1]] },
  ])
    expect(validateClosingSelection(outcome, invalid)).toBeUndefined();
  expect(validateClosingSelection({ ...outcome, receiptIds: ["changed"] }, s)).toBeUndefined();
  expect(closingTask({ ...outcome, findings: Array(11).fill("fact") })).toBeUndefined();
  expect(closingTask(outcome, "Original task as data")?.scope).toEqual({
    workflowId: "commander",
    originalPurpose: "Original task as data",
  });
});

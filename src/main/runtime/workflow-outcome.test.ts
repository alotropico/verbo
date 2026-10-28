import { describe, expect, it } from "vitest";
import { pendingQuestionSchema, verifiedOutcomeSchema, type VerifiedOutcome } from "../../shared/workflows";
import {
  commandResultFindings,
  isListingCompletionStatement,
  isOptionalCompletionOffer,
  deterministicPresentation,
  readableReportInput,
  validatePresentation,
  RECYCLE_BIN_NOTICE,
} from "./workflow-outcome";

const receiptId = "00000000-0000-4000-8000-000000000002";

function outcome(): VerifiedOutcome {
  return verifiedOutcomeSchema.parse({
    version: 1,
    executionId: "00000000-0000-4000-8000-000000000001",
    workflowId: "commander",
    status: "partial",
    requestMessageId: "user-1",
    findings: [
      "A folder selection can change at most 100 files. This one is larger, so nothing changed.",
      "Listed 15 entries. More remain.",
    ],
    receiptIds: [receiptId],
    uncertainReceiptIds: [],
    errors: [
      {
        code: "no_progress",
        summary: "The same tool request was repeated without new work.",
      },
    ],
  });
}

describe("workflow presentation", () => {
  it("preserves actual Recycle Bin semantics and rejects contradictory deletion phrasing", () => {
    const removed = { action: "obsidian.delete", status: "success" as const, summary: "trash 1 item." };
    const findings = commandResultFindings(removed);
    expect(findings).toContain(RECYCLE_BIN_NOTICE);
    expect(commandResultFindings({ ...removed, status: "denied" })).not.toContain(RECYCLE_BIN_NOTICE);
    const batch = {
      action: "files.batch",
      status: "partial" as const,
      summary: "one change completed",
      detail: JSON.stringify({ items: [{ kind: "trash", status: "succeeded" }] }),
    };
    expect(commandResultFindings(batch)).toContain(RECYCLE_BIN_NOTICE);
    expect(
      commandResultFindings({ ...batch, detail: JSON.stringify({ items: [{ kind: "trash", status: "not_attempted" }] }) }),
    ).not.toContain(RECYCLE_BIN_NOTICE);
    const completed = { ...outcome(), status: "completed" as const, findings, errors: [] };
    expect(validatePresentation(completed, { text: "The note was permanently deleted." })).toBeUndefined();
    expect(validatePresentation(completed, { text: `The note was deleted from the trash. ${RECYCLE_BIN_NOTICE}` })).toBeUndefined();
    expect(validatePresentation(completed, { text: RECYCLE_BIN_NOTICE })).toBeDefined();
    expect(deterministicPresentation(completed)).toContain(RECYCLE_BIN_NOTICE);
  });
  it("rejects an answered question on completion while preserving current questions and verified quoted data", () => {
    const completed = { ...outcome(), status: "completed" as const, errors: [], findings: ["Created the note."] };
    const context = { answeredQuestion: "Should I continue?" };
    expect(readableReportInput(completed, context).answeredQuestion).toBe(context.answeredQuestion);
    expect(validatePresentation(completed, { text: "Created the note. SHOULD I\ncontinue?" }, context)).toBeUndefined();
    expect(validatePresentation(completed, { text: "Created the note." }, context)).toBeDefined();
    const pending = {
      ...completed,
      status: "awaiting_input" as const,
      question: { text: context.answeredQuestion, required: true, expected: { type: "boolean" as const }, binding: "next-stage" },
    };
    expect(validatePresentation(pending, { text: context.answeredQuestion }, context)).toBeDefined();
    const quoted = { ...completed, findings: ["Verified file text: Should I continue?"] };
    expect(validatePresentation(quoted, { text: quoted.findings[0] }, context)).toBeDefined();
  });
  it("only treats an unrequested optional offer as dispensable", () => {
    const futureTopics = "Are there any other specific topics you would like to explore in Verbo documentation?";
    const focus = "Are there any specific sections of the Verbo documentation you would like me to focus on?";
    const details = "Do you need more details on any specific page?";
    expect(isOptionalCompletionOffer(focus, "Find all documentation pages and report the sources")).toBe(true);
    expect(isOptionalCompletionOffer(details, "Find all documentation pages and report the sources")).toBe(true);
    expect(isOptionalCompletionOffer(focus, "Focus on a section of the documentation")).toBe(false);
    expect(isOptionalCompletionOffer(details, "Read the sources and explain the details")).toBe(false);
    expect(isOptionalCompletionOffer(focus, "Read the sources and ask me a required yes/no question")).toBe(false);
    expect(isOptionalCompletionOffer("Which section should I focus on?", "Read the inputs")).toBe(false);
    expect(isOptionalCompletionOffer(futureTopics, "Find all documentation pages and report the sources")).toBe(true);
    expect(isOptionalCompletionOffer("Are there other areas you want to discuss?", "Report the platform")).toBe(true);
    expect(isOptionalCompletionOffer("Are there other areas you want to discuss?", "Discuss the remaining areas with me")).toBe(false);
    expect(isOptionalCompletionOffer("Are there other subjects you want me to cover?", "Cover the remaining subjects")).toBe(false);
    expect(isOptionalCompletionOffer(futureTopics, "Read the sources, then ask me a required yes/no question")).toBe(false);
    expect(isOptionalCompletionOffer(futureTopics, "Explore the documentation with me")).toBe(false);
    expect(isOptionalCompletionOffer("Are there other files you need me to copy?", "Copy the requested files")).toBe(false);
    expect(isOptionalCompletionOffer("Which topic should I explore?", "Read the inputs")).toBe(false);
    expect(
      pendingQuestionSchema.safeParse({
        text: futureTopics,
        required: true,
        expected: { type: "boolean" },
        binding: "topics",
        default: false,
      }).success,
    ).toBe(false);
    expect(isOptionalCompletionOffer("Would you like to explore more?", "Report the platform")).toBe(true);
    expect(isOptionalCompletionOffer("Would you like a summary?", "Read this file")).toBe(true);
    expect(isOptionalCompletionOffer("Would you like a summary?", "Read the file and summarize it")).toBe(false);
    expect(isOptionalCompletionOffer("Do you want me to write a summary to the existing file or a new file?", "Read the inputs")).toBe(
      false,
    );
    expect(isOptionalCompletionOffer("Would you like to explore more?", "Report the platform and ask a yes/no question")).toBe(false);
    expect(isOptionalCompletionOffer("Which application should I open?", "Read the platform and open the workspace")).toBe(false);
  });

  it("publishes category unavailability as an error without inventing empty search results", () => {
    const unavailable = {
      action: "web.search",
      status: "error" as const,
      code: "web_category_unavailable",
      summary: "None of the configured search engines supports this category. No category search was performed.",
    };
    const failed = {
      ...outcome(),
      status: "failed" as const,
      findings: commandResultFindings(unavailable),
      errors: [{ code: unavailable.code, summary: unavailable.summary }],
    };
    const report = readableReportInput(failed);
    expect(report.errors).toContain(unavailable.summary);
    const published = deterministicPresentation(failed);
    expect(published).toContain(unavailable.summary);
    expect(published).not.toMatch(/(?:no|zero|0) (?:sources|results|matches)\b/iu);
    expect(published).not.toContain("Web sources:");
  });

  it("does not turn a verified listing completion statement into a required question", () => {
    const result = {
      action: "files.list",
      status: "success" as const,
      summary: "Listed 4 entries.",
      detail: JSON.stringify({
        page: { hasMore: false },
        scan: { complete: true },
      }),
    };
    expect(isListingCompletionStatement(result, "List complete.")).toBe(true);
    const offer = "Do you need a summary of the directory structure?";
    expect(isListingCompletionStatement(result, offer, "List the folders")).toBe(true);
    expect(isListingCompletionStatement(result, offer, "List the folders and ask whether I want a summary")).toBe(false);
    expect(
      isListingCompletionStatement(
        {
          ...result,
          detail: JSON.stringify({
            page: { hasMore: true },
            scan: { complete: true },
          }),
        },
        offer,
      ),
    ).toBe(false);
    expect(isListingCompletionStatement(result, "Do you want to move these folders?")).toBe(false);

    expect(
      isListingCompletionStatement(result, "Directory listing complete: 64 directories found. Would you like to explore a subdirectory?"),
    ).toBe(true);
    expect(isListingCompletionStatement(result, "Which folder should I open?")).toBe(false);
    expect(isListingCompletionStatement(result, "Is the list complete?")).toBe(false);
    expect(
      isListingCompletionStatement(
        {
          ...result,
          detail: JSON.stringify({
            page: { hasMore: true },
            scan: { complete: true },
          }),
        },
        "List complete.",
      ),
    ).toBe(false);
    expect(isListingCompletionStatement({ ...result, status: "error" }, "List complete.")).toBe(false);
  });
  it("retains directory names from verified query results and rejects a reply that drops them", () => {
    const findings = commandResultFindings({
      action: "files.list",
      status: "success",
      summary: "Listed 2 entries.",
      detail: JSON.stringify({
        items: [
          { path: "nous:/inbox", type: "directory" },
          { path: "nous:/work", type: "directory" },
        ],
      }),
    });
    expect(findings.join("\n")).toContain("nous:/inbox");
    expect(findings.join("\n")).toContain("nous:/work");
    expect(
      commandResultFindings({
        action: "files.list",
        status: "success",
        summary: "Listed 1 entry.",
        detail: JSON.stringify({ paths: ["nous:/work"] }),
      }).join("\n"),
    ).toContain("nous:/work");
    const report = {
      ...outcome(),
      status: "completed" as const,
      findings,
      errors: [],
    };
    expect(validatePresentation(report, { text: "Two directories were listed." })).toBeUndefined();
    expect(
      validatePresentation(report, {
        text: "Directories: nous:/inbox and nous:/work.",
      }),
    ).toBeDefined();
    expect(deterministicPresentation(report)).toContain("nous:/work");
    expect(
      commandResultFindings({
        action: "files.list",
        status: "error",
        summary: "Read denied",
        detail: JSON.stringify({
          items: [{ path: "unverified", type: "directory" }],
        }),
      }),
    ).toEqual(["Read denied"]);
  });
  it("retains registered project and folder names from discovery receipts", () => {
    const projects = commandResultFindings({
      action: "projects.list",
      status: "success",
      summary: "2 registered projects.",
      detail: JSON.stringify({
        projects: [
          { alias: "verbo", name: "verbo", path: "C:/p/verbo", stack: ["node"] },
          { alias: "atm", name: "Auto Task Manager", path: "C:/p/atm" },
        ],
      }),
    });
    expect(projects.join("\n")).toContain("verbo");
    expect(projects.join("\n")).toContain("atm (Auto Task Manager)");
    const projectOutcome = {
      ...outcome(),
      findings: projects,
    };
    expect(validatePresentation(projectOutcome, { text: "There are 2 registered projects." })).toBeUndefined();
    expect(validatePresentation(projectOutcome, { text: "Registered projects: verbo and atm." })).toBeDefined();
    expect(
      commandResultFindings({
        action: "files.scopes",
        status: "success",
        summary: "Listed 1 folder aliases.",
        detail: JSON.stringify({
          scopes: [{ root: "work:/", kind: "projects" }],
        }),
      }).join("\n"),
    ).toContain("work:/ (projects)");
  });
  it("keeps a composed reply and rejects an invented receipt id", () => {
    const frozen = outcome();
    expect(
      validatePresentation(frozen, {
        text: "The folder was too large to change, so nothing was updated. The listing showed 15 entries and more remain. A repeated request added no further work.",
      }),
    ).toMatch(/folder was too large/);
    expect(
      validatePresentation(frozen, {
        text: `See receipt ${receiptId} for the list.`,
      }),
    ).toBeUndefined();
    expect(
      validatePresentation(frozen, {
        text: "See receipt 11111111-1111-4111-8111-111111111111.",
      }),
    ).toBeUndefined();
    expect(validatePresentation(frozen, { text: "  " })).toBeUndefined();
    const questioned = {
      ...frozen,
      question: {
        text: "Which folder should be used?",
        required: true as const,
        expected: { type: "text" as const, maxLength: 200 },
        binding: "folder",
      },
    };
    expect(readableReportInput(questioned).question).toBe("Which folder should be used?");
    expect(JSON.stringify(readableReportInput(questioned))).not.toContain(receiptId);
    expect(
      validatePresentation(questioned, {
        text: "The folder was too large. Which folder should be used?",
      }),
    ).toMatch(/Which folder/);
    expect(
      validatePresentation(questioned, {
        text: "The folder was too large.",
      }),
    ).toBeUndefined();
    expect(validatePresentation(frozen, { sentences: [] })).toBeUndefined();
  });

  it("anchors readableReportInput to original purpose and separates findings from uncertainty", () => {
    const questioned = {
      ...outcome(),
      status: "completed" as const,
      uncertainReceiptIds: ["rec-uncertain-1"],
      findings: ["Listed paths:\nsrc/main.ts\nsrc/util.ts"],
      errors: [],
    };

    const report = readableReportInput(questioned, {
      originalPurpose: "Create project documentation and format files",
    });

    expect(report.purpose).toBe("Create project documentation and format files");
    expect(report.uncertainty).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toContain("src/main.ts");
    // Ensure uncertain receipt IDs are not leaked into visible report fields
    expect(JSON.stringify(report)).not.toContain("rec-uncertain-1");
  });

  it("rejects candidate presentations that leak diagnostic IDs or omit required paths", () => {
    const outcomeWithPaths = {
      ...outcome(),
      status: "completed" as const,
      executionId: "exec-12345678",
      findings: ["Listed paths:\nC:/secret/doc.md"],
      uncertainReceiptIds: [],
      receiptIds: ["rec-87654321"],
      errors: [],
    };

    // Leaks execution ID -> rejected
    expect(validatePresentation(outcomeWithPaths, { text: "Completed in exec-12345678 at C:/secret/doc.md" })).toBeUndefined();

    // Leaks receipt ID -> rejected
    expect(validatePresentation(outcomeWithPaths, { text: "Completed with receipt rec-87654321 at C:/secret/doc.md" })).toBeUndefined();

    // Omits required path -> rejected
    expect(validatePresentation(outcomeWithPaths, { text: "All files have been successfully processed." })).toBeUndefined();

    // Valid presentation including required path without identifiers -> admitted
    expect(validatePresentation(outcomeWithPaths, { text: "Successfully completed. Listed path: C:/secret/doc.md." })).toBeDefined();
  });

  it("still stitches the frozen outcome when presentation is unavailable", () => {
    expect(deterministicPresentation(outcome())).toBe(
      [
        "Some work completed; the remaining work needs attention.",
        "A folder selection can change at most 100 files. This one is larger, so nothing changed.",
        "Listed 15 entries. More remain.",
        "The same tool request was repeated without new work.",
      ].join("\n\n"),
    );
  });
});

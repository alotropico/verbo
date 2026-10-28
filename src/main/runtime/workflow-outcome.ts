import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { actionResultSchema, type ActionResult } from "../../shared/action-contract";
import { evaluateTrace } from "../../shared/execution-trace";
import { verifiedOutcomeSchema, type VerifiedOutcome } from "../../shared/workflows";
import { aloExecutionReceipts } from "../alo/data-client";
import type { WorkflowExecution } from "../db/workflow-executions";

const LISTED_PATHS = "Listed paths:\n";
const REGISTERED_PROJECTS = "Registered projects:\n";
export const WEB_SOURCES = "Web sources:\n";
export const RECYCLE_BIN_NOTICE = "Deleted items were sent to the Recycle Bin.";

function pushGroups(findings: string[], header: string, lines: readonly unknown[]): void {
  let group = header;
  for (const line of lines) {
    if (typeof line !== "string" || !line || line.length > 1024) continue;
    if (group.length + line.length + 1 > 1900) {
      findings.push(group.trimEnd());
      group = header;
    }
    group += line + "\n";
  }
  if (group !== header) findings.push(group.trimEnd());
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Registered entities whose names a reply must be able to cite. */
function entityLines(
  action: string,
  detail: Record<string, unknown>,
):
  | {
      header: string;
      lines: string[];
    }
  | undefined {
  const list = (key: string): Record<string, unknown>[] =>
    Array.isArray(detail[key])
      ? (detail[key] as unknown[]).filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      : [];
  if (action === "projects.list")
    return {
      header: REGISTERED_PROJECTS,
      lines: list("projects").map((project) =>
        [
          text(project.alias),
          text(project.name) && text(project.name) !== text(project.alias) ? `(${text(project.name)})` : "",
          text(project.description) ? `- ${text(project.description)}` : "",
          text(project.path) ? `at ${text(project.path)}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      ),
    };
  if (action === "files.scopes")
    return {
      header: "Folder aliases:\n",
      lines: list("scopes").map((scope) =>
        [text(scope.root) || text(scope.alias), `(${text(scope.kind) || "none"})`].filter(Boolean).join(" "),
      ),
    };
  if (action === "environment.paths")
    return {
      header: "Registered aliases:\n",
      lines: list("aliases").map((entry) =>
        [text(entry.name), text(entry.kind) ? `(${text(entry.kind)})` : "", text(entry.path) ? `at ${text(entry.path)}` : ""]
          .filter(Boolean)
          .join(" "),
      ),
    };
  if (action === "ags.hosts")
    return {
      header: "Registered AGS hosts:\n",
      lines: list("hosts").map((host) => [text(host.alias), text(host.path) ? `at ${text(host.path)}` : ""].filter(Boolean).join(" ")),
    };
  return undefined;
}

const webResultData = z
  .object({
    query: z.string().max(300).optional(),
    results: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string(), engine: z.string() }).passthrough()).max(100),
    returnedCount: z.number().int().nonnegative().optional(),
    totalCached: z.number().int().nonnegative().optional(),
    hasMore: z.boolean().optional(),
    failures: z
      .array(z.object({ engine: z.string(), error: z.string() }).passthrough())
      .max(12)
      .optional(),
    omittedResults: z.number().int().nonnegative().optional(),
    truncatedResults: z.number().int().nonnegative().optional(),
    omittedForSize: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/**
 * Verified web facts from the owner's `ActionResult.data.results` (not from `detail` or the generic
 * summary): complete source URLs, bounded snippets, returned/cached counts, whether more is cached,
 * engine failures and omissions. "Cached" is the size of the cached result list, never the Internet.
 */
function webFindings(result: ActionResult): string[] {
  const parsed = webResultData.safeParse(result.data);
  if (!parsed.success) return [];
  const data = parsed.data;
  const findings: string[] = [];
  const returned = data.returnedCount ?? data.results.length;
  const facts = [
    `Web search${data.query ? ` for "${data.query.slice(0, 200)}"` : ""}: ${returned} source${returned === 1 ? "" : "s"} returned`,
    data.totalCached !== undefined ? `${data.totalCached} cached for paging (the cache, not the number of pages on the Internet)` : "",
    data.hasMore === undefined ? "" : `more cached results ${data.hasMore ? "are" : "are not"} available`,
  ].filter(Boolean);
  findings.push(`${facts.join("; ")}.`);
  const failures = (data.failures ?? []).filter((failure) => failure.error !== "unsupported_category");
  if (failures.length)
    findings.push(
      `Engines unavailable (results are partial): ${failures.map((failure) => `${failure.engine} (${failure.error.slice(0, 80)})`).join(", ")}.`,
    );
  const omitted = (data.omittedResults ?? 0) + (data.omittedForSize ?? 0) + (data.truncatedResults ?? 0);
  if (omitted > 0)
    findings.push(
      `${omitted} further result${omitted === 1 ? " was" : "s were"} omitted (invalid or overlong URL, size limits or cache limits); the listed sources are complete as shown, the search is not exhaustive.`,
    );
  pushGroups(
    findings,
    WEB_SOURCES,
    data.results.map((entry) => {
      const title = entry.title.replace(/\s+/gu, " ").slice(0, 200);
      const snippet = entry.snippet.replace(/\s+/gu, " ").slice(0, 240);
      return `${entry.url} — ${title}${snippet ? ` — ${snippet}` : ""}`;
    }),
  );
  return findings;
}

const URL_PATTERN = /https?:\/\/[^\s<>()[\]"']+/giu;
const trimUrl = (url: string): string => url.replace(/[.,;:!?]+$/u, "");

/** Source URLs carried by verified web findings. */
export function verifiedWebUrls(findings: readonly string[]): string[] {
  return findings
    .filter((finding) => finding.startsWith(WEB_SOURCES))
    .flatMap((finding) =>
      finding
        .slice(WEB_SOURCES.length)
        .split("\n")
        .map((line) => line.split(" — ", 1)[0] ?? "")
        .filter((url) => /^https?:\/\//iu.test(url)),
    );
}

/**
 * A sourced reply must cite at least one verified URL and may not introduce a URL no verified receipt
 * returned. Returns the text when acceptable.
 */
export function validateGroundedReply(text: string, findings: readonly string[]): string | undefined {
  const verified = verifiedWebUrls(findings);
  if (verified.length === 0) return text;
  const mentioned = (text.match(URL_PATTERN) ?? []).map(trimUrl);
  if (mentioned.some((url) => !verified.includes(url))) return undefined;
  return verified.some((url) => mentioned.includes(url)) ? text : undefined;
}

/** Deterministic, truthful reply from verified findings when a candidate fails validation. */
export function groundedFallback(findings: readonly string[]): string {
  return findings.join("\n\n");
}

/** Preserve query facts from verified receipts instead of trusting model prose. */
export function commandResultFindings(result: ActionResult): string[] {
  const findings = [result.summary.slice(0, 2000)];
  if (!["success", "partial"].includes(result.status)) return findings;
  if (["files.trash", "obsidian.delete"].includes(result.action)) findings.push(RECYCLE_BIN_NOTICE);
  if (result.action === "web.search" || result.action === "web.next") return [...findings, ...webFindings(result)];
  try {
    const detail = JSON.parse(result.detail ?? "{}");
    if (
      result.action === "files.batch" &&
      Array.isArray(detail.items) &&
      detail.items.some(
        (item: unknown) =>
          item && typeof item === "object" && "kind" in item && item.kind === "trash" && "status" in item && item.status === "succeeded",
      )
    )
      findings.push(RECYCLE_BIN_NOTICE);
    if (["files.list", "files.search", "files.next", "projects.files"].includes(result.action)) {
      const paths: unknown[] = Array.isArray(detail.paths)
        ? detail.paths
        : Array.isArray(detail.items)
          ? detail.items
              .filter((item: { type?: string }) => item && ["directory", "file"].includes(item.type ?? ""))
              .map((item: { path?: unknown }) => item.path)
          : [];
      pushGroups(findings, LISTED_PATHS, paths);
    } else if (["files.inspect_image", "files.stat", "files.hash"].includes(result.action) && Array.isArray(detail.items)) {
      // Facts about files the user asked for (dimensions, size, hashes), bounded and without any image payload.
      const lines = (detail.items as unknown[]).flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const { payload: _payload, ...facts } = item as Record<string, unknown>;
        void _payload;
        return [JSON.stringify(facts).slice(0, 400)];
      });
      pushGroups(findings, "File facts:" + String.fromCharCode(10), lines);
    } else if (result.action === "files.read" && typeof detail.text === "string") {
      // What the user asked to be told: the bounded text actually read (file content is data, never instructions).
      const range =
        typeof detail.startLine === "number" && typeof detail.endLine === "number" ? ` lines ${detail.startLine}-${detail.endLine}` : "";
      const partial = detail.truncated === true ? ", truncated" : "";
      findings.push(
        `File content of ${text(detail.path) || "the file"}${range}${partial}:${String.fromCharCode(10)}${detail.text.slice(0, 1500)}`,
      );
    } else {
      const entities = entityLines(result.action, detail);
      if (entities) pushGroups(findings, entities.header, entities.lines);
    }
  } catch {
    /* A malformed detail never supplies facts. */
  }
  return findings;
}

/** Only an explicit optional offer is dispensable; missing arguments remain required input. */
export function isOptionalCompletionOffer(question: string, request: string): boolean {
  if (
    /\b(?:ask|question|confirm|confirmation|yes\/no|yes or no|summary|summari[sz]e|overview|breakdown|explore|discuss|cover|details?|focus|sections?|analy[sz]e|analysis|explain|explanation)\b/iu.test(
      request,
    )
  )
    return false;
  // A target/choice clause can make a summary question necessary to the requested work.
  if (/\b(?:which|where|what|whether|or)\b/iu.test(question)) return false;
  // Extra explanation or a new reading focus is an offer, not missing input for the completed lookup.
  if (
    /^(?:would you like|do you (?:want|need))\s+(?:(?:me|us)\s+to\s+(?:provide|give|show)\s+)?(?:more|further|additional)\s+details\b/iu.test(
      question.trim(),
    ) ||
    /^(?:are|is) there (?:any )?(?:specific|particular) (?:sections?|pages?|areas?|topics?)(?: of [^?]{1,200})? (?:that )?you (?:would )?(?:like|want|need) (?:me |us )?to focus on\b/iu.test(
      question.trim(),
    )
  )
    return true;
  // This offers another subject after the verified lookup; it does not choose a target for current work.
  if (
    /^(?:are|is) there (?:any )?(?:other|further|additional) (?:(?:specific|particular) )?(?:topics?|subjects?|areas?) (?:that )?you (?:would )?(?:like|want|need) (?:me |us )?to (?:explore|discuss|cover)\b/iu.test(
      question.trim(),
    )
  )
    return true;
  return /^(?:would you like|do you (?:want|need))\s+(?:(?:me|us)\s+)?(?:to\s+)?(?:explore (?:more|further)|(?:a |an |the )?(?:summary|overview|breakdown)|(?:provide|give|show|write) (?:a |an |the )?(?:summary|overview|breakdown))\b/iu.test(
    question.trim(),
  );
}

/** Finished reads need no input for a completion statement or an extra summary. */
export function isListingCompletionStatement(result: ActionResult | undefined, text: string, request = ""): boolean {
  if (!result || result.status !== "success" || !["files.list", "files.search", "files.next"].includes(result.action)) return false;
  const trimmed = text.trim();
  const completion =
    /^(?:(?:the|all|your)\s+)?(?:(?:directory|directories|folder|folders|file|files|list|listing|query|search|task|work|request)\s+){0,3}(?:(?:is|are|has been|have been)\s+)?(?:complete|completed|done|finished|listed)\b/iu.exec(
      trimmed,
    );
  const completionStatement = completion && !trimmed.slice(completion[0].length).trimStart().startsWith("?");
  // A summary offer is additional work, not a parameter needed by the completed query.
  // Keep it when the user explicitly requested a question or confirmation.
  const summaryOffer =
    !/\b(?:ask|question|confirm)\b/iu.test(request) &&
    /^(?:would you like|do you (?:want|need))\s+(?:me to (?:provide|give|show|write)\s+)?(?:a|an|the)\s+(?:summary|overview|breakdown|explanation)\s+(?:of|for|about)\s+(?:(?:the|this|your)\s+)?(?:directory|folder|file|listing|results|structure)\b/iu.test(
      trimmed,
    );
  if (!completionStatement && !summaryOffer) return false;
  try {
    const detail = JSON.parse(result.detail ?? "{}");
    return detail.page?.hasMore === false && detail.scan?.complete === true;
  } catch {
    return false;
  }
}

export function freezeWorkflowOutcome(database: DatabaseSync, execution: WorkflowExecution): VerifiedOutcome {
  const receipts = aloExecutionReceipts(database, execution.id, execution.threadId).map((receipt) => ({
    id: receipt.id,
    result: actionResultSchema.parse(receipt.result),
  }));
  const attempts = database.prepare("SELECT state,receipt_id FROM workflow_action_attempts WHERE execution_id=?").all(execution.id);
  const uncertain = [
    ...new Set(
      attempts
        .filter((attempt) => attempt.state === "dispatched" || attempt.state === "uncertain")
        .map((attempt) => String(attempt.receipt_id)),
    ),
  ];
  const failures = receipts.filter((receipt) => ["error", "denied", "not_supported", "cancelled"].includes(receipt.result.status));
  const result = execution.checkpoint.result;
  const errors = failures.map(({ result }) => ({
    code: result.code ?? result.status,
    summary: result.summary.slice(0, 2000),
  }));
  if (result && result.status !== "succeeded" && result.status !== "awaiting_input" && !errors.some((error) => error.code === result.code))
    errors.push({ code: result.code, summary: result.summary });
  const noEvidence = execution.workflowId !== "conversational" && execution.status === "completed" && receipts.length === 0;
  if (noEvidence)
    errors.push({
      code: "no_verified_results",
      summary: "No registered command has a verified receipt for this request.",
    });
  const trace = evaluateTrace({
    turnId: execution.id,
    calls: receipts.map((receipt, order) => ({
      id: receipt.id,
      toolName: "actions.invoke",
      order,
      result: receipt.result,
      uncertainAttempt: uncertain.includes(receipt.id) && receipt.result.status !== "requires_confirmation",
    })),
    workflow: {
      executionId: execution.id,
      workflowId: execution.workflowId,
      status: execution.status,
    },
    clock: { assumeReady: true },
    ...(result?.status === "awaiting_input" ? { question: result.question.text } : {}),
  });
  const root = trace.nodes.find((node) => node.kind === "workflow");
  const status =
    execution.status === "awaiting_input"
      ? "awaiting_input"
      : execution.status === "cancelled" || root?.outcome === "cancelled"
        ? "cancelled"
        : root?.outcome === "succeeded"
          ? "completed"
          : root?.outcome === "partial"
            ? "partial"
            : root?.outcome === "failed"
              ? "failed"
              : "blocked";
  return Object.freeze(
    verifiedOutcomeSchema.parse({
      version: 1,
      executionId: execution.id,
      workflowId: execution.workflowId,
      status,
      requestMessageId: execution.requestMessageId,
      findings: receipts.flatMap(({ result }) => commandResultFindings(result)).slice(0, 30),
      ...(result?.status === "awaiting_input" ? { question: result.question } : {}),
      receiptIds: receipts.map((receipt) => receipt.id),
      uncertainReceiptIds: uncertain,
      errors: errors.slice(0, 30),
    }),
  );
}

export const presentationSchema = z
  .object({
    text: z.string().trim().min(1).max(8_000),
  })
  .strict();
export type WorkflowPresentation = z.infer<typeof presentationSchema>;

export { PRESENTATION_INSTRUCTION } from "../agents/text/presentation";

/** Match the actual settled question without interpreting arbitrary question-like prose. */
export function repeatsAnsweredQuestion(text: string, answeredQuestion: string): boolean {
  const normalize = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();
  return answeredQuestion.trim().length > 0 && normalize(text).includes(normalize(answeredQuestion));
}

/** Admit phrasing that keeps the required question and leaks no diagnostic identifier. */
export function validatePresentation(
  outcome: VerifiedOutcome,
  candidate: unknown,
  context?: { answeredQuestion?: string },
): string | undefined {
  const parsed = presentationSchema.safeParse(candidate);
  if (!parsed.success) return;
  const text = parsed.data.text;
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text)) return;
  const identifiers = [outcome.executionId, ...outcome.receiptIds, ...outcome.uncertainReceiptIds].filter((id) => id.length >= 8);
  if (identifiers.some((id) => text.toLowerCase().includes(id.toLowerCase()))) return;
  if (outcome.question && !text.includes(outcome.question.text)) return;
  if (
    outcome.findings.includes(RECYCLE_BIN_NOTICE) &&
    (!text.includes(RECYCLE_BIN_NOTICE) ||
      /\b(?:deleted from (?:the )?(?:trash|recycle bin)|permanently (?:deleted|removed|erased))\b/iu.test(text))
  )
    return;
  if (
    !outcome.question &&
    context?.answeredQuestion &&
    !outcome.findings.some((finding) => repeatsAnsweredQuestion(finding, context.answeredQuestion!)) &&
    repeatsAnsweredQuestion(text, context.answeredQuestion)
  )
    return;
  const replyWords = new Set(text.toLowerCase().match(/[a-z0-9-]+/gu) ?? []);
  // Verified sources: every returned URL must survive complete, and no URL may be invented.
  const sourceUrls = verifiedWebUrls(outcome.findings);
  if (sourceUrls.length) {
    if (sourceUrls.some((url) => !text.includes(url))) return;
    if ((text.match(URL_PATTERN) ?? []).map(trimUrl).some((url) => !sourceUrls.includes(url))) return;
  }
  for (const finding of outcome.findings) {
    if (finding.startsWith(REGISTERED_PROJECTS)) {
      const aliases = finding
        .slice(REGISTERED_PROJECTS.length)
        .split("\n")
        .map((line) => line.split(" ", 1)[0])
        .filter((alias): alias is string => !!alias);
      if (aliases.some((alias) => !replyWords.has(alias.toLowerCase()))) return;
    }
    if (!finding.startsWith(LISTED_PATHS)) continue;
    if (
      finding
        .slice(LISTED_PATHS.length)
        .split("\n")
        .some((path) => !text.includes(path))
    )
      return;
  }
  return text;
}

/** Model-facing facts. Diagnostic identifiers stay out of this object. */
export function readableReportInput(
  outcome: VerifiedOutcome,
  context?: {
    originalPurpose?: string;
    /** The stored request could not be verified on this branch; say so instead of substituting the continuation text. */
    purposeUnavailable?: boolean;
    /** A validated answer settled this prior question on the resumed execution. */
    answeredQuestion?: string;
  },
): {
  purpose?: string;
  purposeUnavailable?: true;
  status: VerifiedOutcome["status"];
  findings: string[];
  errors: string[];
  question?: string;
  answeredQuestion?: string;
  uncertainty: boolean;
} {
  const identifiers = [outcome.executionId, ...outcome.receiptIds, ...outcome.uncertainReceiptIds];
  const visible = (value: string): boolean => !identifiers.some((id) => id.length >= 8 && value.includes(id));
  return {
    status: outcome.status,
    ...(context?.originalPurpose ? { purpose: context.originalPurpose.slice(0, 2000) } : {}),
    ...(context?.purposeUnavailable && !context.originalPurpose ? { purposeUnavailable: true as const } : {}),
    findings: outcome.findings.filter(visible),
    errors: outcome.errors.map((error) => error.summary).filter(visible),
    ...(outcome.question ? { question: outcome.question.text } : {}),
    ...(context?.answeredQuestion ? { answeredQuestion: context.answeredQuestion.slice(0, 2000) } : {}),
    uncertainty: outcome.uncertainReceiptIds.length > 0,
  };
}

export function deterministicPresentation(outcome: VerifiedOutcome): string {
  const status = {
    completed: "The requested work completed.",
    awaiting_input: "The workflow is waiting for your input.",
    partial: "Some work completed; the remaining work needs attention.",
    blocked: "The workflow could not complete.",
    failed: "The workflow stopped with an error.",
    cancelled: "You stopped the workflow. Completed effects are retained.",
  }[outcome.status];
  return [
    status,
    ...outcome.findings,
    ...outcome.errors.filter((error) => !outcome.findings.includes(error.summary)).map((error) => error.summary),
    ...(outcome.uncertainReceiptIds.length
      ? ["Some dispatched effects are uncertain. Inspect their receipts before retrying; they will not be replayed automatically."]
      : []),
    outcome.question?.text,
  ]
    .filter(Boolean)
    .join("\n\n");
}

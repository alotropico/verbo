import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { attachmentRefSchema } from "../../shared/attachments";
import { actionResultSchema, confirmedWriteSchema, confirmedWritesSchema, type ActionResult } from "../../shared/action-contract";
import { evaluateTrace, supersededTraceCalls } from "../../shared/execution-trace";
import { verifiedOutcomeSchema, type VerifiedOutcome } from "../../shared/workflows";
import { aloExecutionReceipts } from "../alo/data-client";
import type { WorkflowExecution } from "../db/workflow-executions";
import { missingLookupFields } from "./answer-completion";

const LISTED_PATHS = "Listed paths:\n";
const REGISTERED_PROJECTS = "Registered projects:\n";
const FILE_EXCERPTS = "Matched file excerpts (partial text):\n";
const CONFIRMED_WRITE = "Confirmed write:\n";
const ENTITY_INVENTORY = "Entity inventory:\n";
const entityInventorySchema = z.object({
  exactTotal: z.number().int().nonnegative().nullable(),
  names: z.array(z.string().min(1).max(200)).max(20),
  more: z.boolean(),
});
function entityInventory(finding: string): z.infer<typeof entityInventorySchema> | undefined {
  if (!finding.startsWith(ENTITY_INVENTORY)) return;
  try {
    const parsed = entityInventorySchema.safeParse(JSON.parse(finding.slice(ENTITY_INVENTORY.length)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  }
}
function confirmedWrite(finding: string): z.infer<typeof confirmedWriteSchema> | undefined {
  if (!finding.startsWith(CONFIRMED_WRITE)) return;
  try {
    const parsed = confirmedWriteSchema.safeParse(JSON.parse(finding.slice(CONFIRMED_WRITE.length)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  }
}
export function hasConfirmedWrites(outcome: VerifiedOutcome): boolean {
  return outcome.findings.some((finding) => confirmedWrite(finding) !== undefined);
}
export function conciseWriteConfirmation(outcome: VerifiedOutcome): string | undefined {
  if (outcome.status !== "completed" || outcome.uncertainReceiptIds.length || outcome.question) return;
  const paths = [
    ...new Set(
      outcome.findings.flatMap((finding) => {
        const write = confirmedWrite(finding);
        return write ? [write.path] : [];
      }),
    ),
  ];
  return paths.length ? [...paths.map((path) => "Saved " + path + "."), ...outcome.findings.filter((fact) => fact.startsWith("Copied "))].join("\n") : undefined;
}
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
    retrievedAt: z.iso.datetime().optional(),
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

/** Empty searches and publication records can be reported directly. A title
 * and publication date alone cannot establish the findings of a paper. */
export function searchRecordReply(result: ActionResult, showResults = false): string | undefined {
  if (result.action !== "web.search" || result.status !== "success") return;
  const parsed = webResultData.safeParse(result.data);
  if (!parsed.success) return;
  const { results, hasMore } = parsed.data;
  if (!results.length && hasMore === false)
    return "I couldn't verify this online. The search returned no sources, so the question is still open.";
  if (!results.length || results.some(({ url }) => !z.httpUrl().safeParse(url).success || /[\s<>\[\]\\]/u.test(url))) return;
  const publications = results.every(({ engine, url }) => engine === "crossref" && url.startsWith("https://doi.org/10."));
  if (!publications && (!showResults || results.some(({ engine }) => engine === "crossref"))) return;
  const plain = (text: string) => text.replace(/\s+/gu, " ").replace(/[\\[\]<>*_~]/gu, "\\$&").trim();
  if (!publications) {
    // Present requested results without generating claims from untrusted snippets.
    const items = results.slice(0, 5).map(({ title, snippet, url }) =>
      "- [" + plain(title) + "](" + url + ")" + (snippet ? "\n  " + plain(snippet) : ""),
    );
    return validateGroundedReply("Search results (snippets only)\n\n" + items.join("\n\n"), commandResultFindings(result));
  }
  const records = results.slice(0, 5).map(({ title, snippet, url }) => {
    const metadata = plain(snippet.replace(/^Crossref publication metadata only \/ /u, ""));
    return "- [" + plain(title) + "](" + url + ") - " + metadata;
  });
  const text = "I found related journal articles in Crossref. I could verify the publication records only.\n\n" + records.join("\n");
  return validateGroundedReply(text, commandResultFindings(result));
}

/** Cache exhaustion is meaningful only on a successful, schema-validated web result. */
export function hasExhaustedWebCache(result: ActionResult): boolean {
  if (result.status !== "success" || !["web.search", "web.next"].includes(result.action)) return false;
  const parsed = webResultData.safeParse(result.data);
  return parsed.success && parsed.data.hasMore === false;
}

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
  findings.push(
    `Evidence: search snippets only${data.retrievedAt ? `; retrieved ${data.retrievedAt}` : "; retrieval time not captured"}. Publication and event dates are unverified unless stated in the source evidence; forecasts are not observed results.`,
  );
  const returned = data.returnedCount ?? data.results.length;
  const facts = [
    `Web search${data.query ? ` for "${data.query.slice(0, 200)}"` : ""}: ${returned} source${returned === 1 ? "" : "s"} returned`,
    data.totalCached !== undefined ? `${data.totalCached} cached for paging (the cache, not the number of pages on the Internet)` : "",
    data.hasMore === undefined ? "" : `more cached results ${data.hasMore ? "are" : "are not"} available`,
  ].filter(Boolean);
  findings.push(`${facts.join("; ")}.`);
  const failures = (data.failures ?? []).filter((failure) => failure.error !== "unsupported_category");
  if (failures.length && result.status === "partial")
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

const URL_PATTERN = /https?:\/\/[^\s<>[\]"']+|\bwww\.[^\s<>[\]"']+|\]\(\/\/[^\s)]+/giu;

/** Markdown destinations retain URL punctuation that a bare-text autolink may discard. */
function markdownSourceTargets(text: string): string[] {
  const targets: string[] = [];
  let cursor = 0;
  while ((cursor = text.indexOf("](", cursor)) !== -1) {
    cursor += 2;
    const angled = text[cursor] === "<";
    if (angled) cursor++;
    const start = cursor;
    let depth = 0;
    while (cursor < text.length) {
      const char = text[cursor]!;
      if (angled ? char === ">" : /\s/u.test(char) || (char === ")" && depth === 0)) break;
      if (char === "(") depth++;
      if (char === ")") depth--;
      cursor++;
    }
    const target = text.slice(start, cursor);
    if (/^(?:https?:\/\/|\/\/|www\.)/iu.test(target)) targets.push(target);
  }
  return targets;
}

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

export type GroundedReplyValidation =
  | { ok: true; text: string }
  | {
      ok: false;
      code: string;
      reason: string;
      unverifiedUrls?: string[];
      verifiedUrls?: string[];
    };

export function checkGroundedReply(text: string, findings: readonly string[], countOnly = false): GroundedReplyValidation {
  for (const finding of findings) {
    const inventory = entityInventory(finding);
    if (!inventory) continue;
    if (countOnly && inventory.exactTotal === null)
      return { ok: false, code: "unknown_entity_count", reason: "The inventory has no verified total" };
    if (!countOnly && inventory.names.some((name) => !text.includes(name)))
      return { ok: false, code: "missing_entity_name", reason: "Reply omitted a returned entity name" };
    if (inventory.exactTotal !== null && !new RegExp(`(?:^|[^\\d])${inventory.exactTotal}(?!\\d)`, "u").test(text))
      return { ok: false, code: "missing_entity_count", reason: "Reply omitted the verified exact entity count" };
  }
  const verified = verifiedWebUrls(findings);
  if (verified.length === 0) return { ok: true, text };
  let remaining = text;
  let cited = false;
  for (const url of [...new Set(verified)].sort((a, b) => b.length - a.length)) {
    // A verified URL prefix must not authorize an invented URL suffix.
    remaining = remaining.replace(
      new RegExp(url.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") + "(?=$|[\\s<>\\[\\]\"'`]|[),.;:!?]+(?=$|[\\s<>\\[\\]\"'`]))", "gu"),
      () => {
        cited = true;
        return " ";
      },
    );
  }
  const unverified = [
    ...new Set([...markdownSourceTargets(text).filter((url) => !verified.includes(url)), ...(remaining.match(URL_PATTERN) ?? [])]),
  ];
  if (unverified.length > 0) {
    return {
      ok: false,
      code: "unverified_url_cited",
      reason: `Cited unverified URL ${unverified[0]}`,
      unverifiedUrls: unverified,
      verifiedUrls: verified,
    };
  }
  if (!cited) {
    return {
      ok: false,
      code: "missing_verified_url",
      reason: "Reply did not cite any verified source URL",
      verifiedUrls: verified,
    };
  }
  return { ok: true, text };
}

/**
 * A sourced reply must cite at least one verified URL and may not introduce a URL no verified receipt
 * returned. Returns the text when acceptable.
 */
export function validateGroundedReply(text: string, findings: readonly string[]): string | undefined {
  const checked = checkGroundedReply(text, findings);
  return checked.ok ? checked.text : undefined;
}

/** Deterministic, truthful reply from verified findings when a candidate fails validation. */
export function groundedFallback(findings: readonly string[]): string {
  const urls = verifiedWebUrls(findings);
  if (urls.length) {
    const sources = [...new Set(urls)].slice(0, 3).map((url) => {
      const line = findings
        .filter((f) => f.startsWith(WEB_SOURCES))
        .flatMap((f) => f.slice(WEB_SOURCES.length).split("\n"))
        .find((line) => line.startsWith(url));
      const title =
        line
          ?.split(" — ")[1]
          ?.replace(/[[\]<>]/gu, "")
          .slice(0, 120) || new URL(url).hostname;
      return `[${title}](${url})`;
    });
    return `I found relevant sources, but could not verify a complete answer. ${sources.join(" · ")}`;
  }
  return fallbackFindings(findings).join("\n\n");
}

/** Search excerpt records are evidence for synthesis and inspection, never fallback reply prose. */
function fallbackFindings(findings: readonly string[]): string[] {
  return [...new Set(findings)]
    .filter((finding) => !finding.replace(/^Recorded result: /u, "").startsWith(FILE_EXCERPTS))
    .map((finding) => {
      const inventory = entityInventory(finding);
      if (inventory)
        return [
          inventory.exactTotal === null
            ? "Entity total is not established (partial scan)."
            : `Verified entity total: ${inventory.exactTotal}.`,
          ...inventory.names.map((name) => `- ${name}`),
          ...(inventory.more ? ["More entity records remain; these names are a bounded page."] : []),
        ].join("\n");
      const write = confirmedWrite(finding);
      if (!write) return finding;
      const header = `Saved ${write.path} (${write.contentLength} characters).`;
      if (write.content === undefined || write.content.length === 0) return header;
      const fence = "`".repeat(Math.max(3, ...(write.content.match(/`+/gu) ?? []).map((run) => run.length + 1)));
      return `${header}\n\nExact content:\n${fence}text\n${write.content}\n${fence}`;
    });
}

/** Preserve query facts from verified receipts instead of trusting model prose. */
export function commandResultFindings(result: ActionResult): string[] {
  const findings = [result.action === "memory.add" && result.status === "success"
    ? "Saved the preference." : result.summary.slice(0, 2000)];
  if (!["success", "partial"].includes(result.status)) return findings;
  const writes = confirmedWritesSchema.safeParse(result.data);
  if (writes.success) {
    for (const write of writes.data.confirmedWrites) {
      const fact = `${CONFIRMED_WRITE}${JSON.stringify(write)}`;
      if (fact.length <= 2000) findings.push(fact);
    }
  }
  if (["files.trash", "obsidian.delete"].includes(result.action)) findings.push(RECYCLE_BIN_NOTICE);
  if (result.action === "web.search" || result.action === "web.next") return [...findings, ...webFindings(result)];
  if (result.action === "web.read") {
    const page = z
      .object({
        url: z.string(),
        title: z.string().optional(),
        content: z.string(),
        truncated: z.boolean().optional(),
        retrievedAt: z.iso.datetime().optional(),
      })
      .passthrough()
      .safeParse(result.data);
    if (page.success) {
      const title = (page.data.title ?? "").replace(/\s+/gu, " ").slice(0, 200);
      findings.push(`${WEB_SOURCES}${page.data.url}${title ? ` — ${title}` : ""}`);
      findings.push(
        `Page text of ${page.data.url}${page.data.truncated || page.data.content.length > 1500 ? " (truncated)" : ""}${page.data.retrievedAt ? `; retrieved ${page.data.retrievedAt}` : ""}:\n${page.data.content.slice(0, 1500)}`,
      );
    }
    return findings;
  }
  try {
    const detail = JSON.parse(result.detail ?? "{}");
    if (result.action === "memory.list") {
      const page = z.object({ entries: z.array(z.object({ text: z.string() })) }).safeParse(detail);
      if (page.success && page.data.entries.length && result.status === "success") {
        findings.length = 0;
        pushGroups(findings, "Preferences visible to Commander\n", page.data.entries.map((entry) => "- " + entry.text));
      }
    }
    if (["files.copy", "files.move", "files.rename", "obsidian.move"].includes(result.action)) {
      const changes = z.object({ items: z.array(z.object({
        kind: z.enum(["move", "copy", "rename"]), status: z.literal("succeeded"), from: z.string(), to: z.string(),
      })) }).safeParse(detail);
      if (changes.success && changes.data.items.length && result.status === "success") {
        findings[0] = changes.data.items.map((item) =>
          ({ copy: "Copied ", move: "Moved ", rename: "Renamed " }[item.kind]) + item.from + " to " + item.to + ".").join("\n").slice(0, 2000);
      }
    }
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
      if (
        detail.operation === "enumerate" &&
        Array.isArray(detail.items) &&
        detail.items.every((item: Record<string, unknown>) => item && item.documentRole === "entity" && typeof item.title === "string")
      ) {
        const inventory = entityInventorySchema.safeParse({
          exactTotal: detail.page?.totalKnown ?? null,
          names: detail.items.slice(0, 20).map((item: { title: string }) => item.title),
          more: detail.page?.hasMore === true || detail.items.length > 20,
        });
        if (inventory.success) findings.push(ENTITY_INVENTORY + JSON.stringify(inventory.data));
      }
      const paths: unknown[] = Array.isArray(detail.paths)
        ? detail.paths
        : Array.isArray(detail.items)
          ? detail.items
              .filter((item: { type?: string }) => item && ["directory", "file"].includes(item.type ?? ""))
              .map((item: { path?: unknown }) => item.path)
          : [];
      pushGroups(findings, LISTED_PATHS, paths);
      const roles =
        detail.counts &&
        typeof detail.counts === "object" &&
        "roles" in detail.counts &&
        detail.counts.roles &&
        typeof detail.counts.roles === "object"
          ? (detail.counts.roles as Record<string, unknown>)
          : undefined;
      if (roles) {
        const entityCount = typeof roles.entity === "number" ? roles.entity : 0;
        const schemaCount = typeof roles.schema === "number" ? roles.schema : 0;
        const templateCount = typeof roles.template === "number" ? roles.template : 0;
        if (entityCount > 0 || schemaCount > 0 || templateCount > 0) {
          findings.push(
            `Document role counts: ${entityCount} entity note(s), ${schemaCount} schema note(s), ${templateCount} template note(s).`,
          );
        }
      }
      if (["files.search", "files.next"].includes(result.action) && Array.isArray(detail.items)) {
        const excerpts = detail.items.flatMap((item: unknown): string[] => {
          if (!item || typeof item !== "object") return [];
          const { path, snippet, line, documentRole, entityKind, title } = item as Record<string, unknown>;
          if (typeof path !== "string" || typeof snippet !== "string" || !snippet) return [];
          return [
            JSON.stringify({
              path,
              ...(typeof title === "string" ? { title } : {}),
              ...(typeof documentRole === "string" ? { documentRole } : {}),
              ...(typeof entityKind === "string" ? { entityKind } : {}),
              ...(Number.isInteger(line) && Number(line) > 0 ? { line } : {}),
              snippet: snippet.slice(0, 600),
            }),
          ];
        });
        pushGroups(findings, FILE_EXCERPTS, excerpts);
      }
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
export function isOptionalCompletionOffer(question: string, request: string, lastResult?: ActionResult): boolean {
  const normalizedRequest = request.normalize("NFD").replace(/\p{M}/gu, "");
  if (
    /^(?:is|are) (?:the |this |these )?(?:(?:provided|reported|retrieved|above) )?(?:information|explanation|answer|summary|report|results?|facts?|details?) (?:accurate|correct|clear|helpful)\?$/iu.test(
      question.trim(),
    ) &&
    !/\b(?:ask|question|confirm\w*|yes\/no|yes or no|pergunt\w*|pregunt\w*)\b/iu.test(normalizedRequest)
  )
    return true;
  if (
    /\b(?:pergunt\w*|pregunt\w*|confirm\w*|sim\s*\/\s*nao|si\s*\/\s*no|resum\w*|explic\w*|detalh\w*|detall\w*|liste|listar|enumera\w*)\b/iu.test(
      normalizedRequest,
    ) ||
    /\b(?:ask|question|confirm|confirmation|yes\/no|yes or no|summary|summari[sz]e|overview|breakdown|explore|discuss|cover|details?|focus|sections?|analy[sz]e|analysis|explain|explanation)\b/iu.test(
      request,
    )
  )
    return false;
  // These complete offers add a separate read-only listing; arbitrary suffixes could ask for a mutation.
  if (
    /^(?:Deseja|Quer|Gostaria de) (?:que eu liste|listar) (?:os )?outros arquivos(?: ou projetos)?(?: registrados)?(?: neste escopo)?(?: para mais informaç[õo]es)?\?$/iu.test(
      question.trim(),
    ) ||
    /^¿?(?:Quieres|Deseas) (?:que enumere|enumerar) (?:los )?otros archivos(?: o proyectos)?(?: registrados)?(?: en este [áa]mbito)?(?: para m[áa]s informaci[óo]n)?\?$/iu.test(
      question.trim(),
    )
  )
    return true;
  // A target/choice clause can make a summary question necessary to the requested work.
  if (/\b(?:which|where|what|whether|or)\b/iu.test(question)) return false;
  // A new-topic search offer cannot supply input for pages that have already been exhausted.
  // Keep it if more pages remain, the result is uncertain, or the user requested this additional search.
  if (
    /^would you like (?:me |us )?to search for (?:more|other|additional)(?: specific)? [^?]{1,160} (?:topics|subjects)\?$/iu.test(
      question.trim(),
    ) &&
    !/\b(?:more|further|additional|specific|topics?|subjects?)\b/iu.test(request) &&
    lastResult?.status === "success" &&
    ["web.search", "web.next"].includes(lastResult.action)
  ) {
    const parsed = webResultData.safeParse(lastResult.data);
    return parsed.success && parsed.data.hasMore === false;
  }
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

// Only the registry's live search responses can supply this evidence. Never
// accept findings, IDs or an inventory from the model as command results.
export function isInlineSearch(result: ActionResult): boolean {
  return !result.receiptId && !result.operationId && result.activity === "search" &&
    result.status === "success" && result.code !== "duplicate_feedback" &&
    ["files.search", "files.next", "web.search", "web.next"].includes(result.action);
}

export function freezeWorkflowOutcome(
  database: DatabaseSync,
  execution: WorkflowExecution,
  ownerReceipts = aloExecutionReceipts(database, execution.id, execution.threadId),
  liveSearches: readonly ActionResult[] = [],
  returnedImage?: ActionResult,
): VerifiedOutcome {
  const receipts = ownerReceipts.map((receipt) => ({
    id: receipt.id,
    result: actionResultSchema.parse(receipt.result),
  }));
  const evidence = [...receipts];
  if (execution.workflowId === "commander") {
    // CLI media operations return a managed copy, not an owner receipt.
    // Only count a new image pinned to this execution in this thread.
    if (returnedImage?.action === "media.rotate" && returnedImage.status === "success") {
      const parsed = z.object({ attachment: attachmentRefSchema }).safeParse(returnedImage.data);
      const attachment = parsed.success ? parsed.data.attachment : undefined;
      const inputs = execution.parameters.attachmentIds;
      if (attachment?.mediaType.startsWith("image/") && Array.isArray(inputs) && !inputs.includes(attachment.id) &&
          database.prepare(`SELECT 1 FROM attachments a JOIN workflow_content_refs r ON a.id=r.attachment_id
            WHERE r.execution_id=? AND a.thread_id=? AND a.id=? AND a.media_type=? AND a.byte_size>0`)
            .get(execution.id, execution.threadId, attachment.id, attachment.mediaType))
        evidence.push({ id: "image-" + attachment.id, result: actionResultSchema.parse(returnedImage) });
    }
    for (const result of liveSearches) {
      if (isInlineSearch(result)) {
        // This local trace key is never published as a receipt ID.
        evidence.push({ id: "search-" + evidence.length, result: actionResultSchema.parse(result) });
      }
    }
  }
  const attempts = database.prepare("SELECT state,receipt_id FROM workflow_action_attempts WHERE execution_id=?").all(execution.id);
  const uncertain = [
    ...new Set(
      attempts
        .filter((attempt) => attempt.state === "dispatched" || attempt.state === "uncertain")
        .map((attempt) => String(attempt.receipt_id)),
    ),
  ];
  const result = execution.checkpoint.result;
  const workflow = { executionId: execution.id, workflowId: execution.workflowId, status: execution.status };
  const calls = evidence.map((receipt, order) => ({
    id: receipt.id,
    toolName: "actions.invoke",
    order,
    result: receipt.result,
    uncertainAttempt: uncertain.includes(receipt.id) && receipt.result.status !== "requires_confirmation",
  }));
  const superseded = supersededTraceCalls(calls, workflow);
  const currentEvidence = evidence.filter((receipt) => !superseded.has(receipt.id));
  const failures = currentEvidence.filter((receipt) => ["error", "denied", "not_supported", "cancelled"].includes(receipt.result.status));
  const errors = failures.map(({ result }) => ({
    code: result.code ?? result.status,
    summary: result.summary.slice(0, 2000),
  }));
  if (result && result.status !== "succeeded" && result.status !== "awaiting_input" && !errors.some((error) => error.code === result.code))
    errors.push({ code: result.code, summary: result.summary });
  const noEvidence = execution.workflowId !== "conversational" && execution.status === "completed" && evidence.length === 0;
  if (noEvidence)
    errors.push({
      code: "no_verified_results",
      summary: "No registered command returned a verified result for this request.",
    });
  const trace = evaluateTrace({
    turnId: execution.id,
    calls,
    workflow,
    clock: { assumeReady: true },
    ...(result?.status === "awaiting_input" ? { question: result.question.text } : {}),
  }, superseded);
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
      findings: boundedFindings(currentEvidence.flatMap(({ result }) => commandResultFindings(result))),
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

export function boundedFindings(findings: string[]): string[] {
  return findings.length <= 30
    ? findings
    : [
        ...findings.slice(0, 29),
        `${findings.length - 29} further findings omitted by the report size limit; absence from this report does not establish absence from the sources.`,
      ];
}

export { PRESENTATION_INSTRUCTION } from "../agents/text/presentation";

/** Match the actual settled question without interpreting arbitrary question-like prose. */
export function repeatsAnsweredQuestion(text: string, answeredQuestion: string): boolean {
  const normalize = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();
  return answeredQuestion.trim().length > 0 && normalize(text).includes(normalize(answeredQuestion));
}

export type PresentationValidation = { ok: true; text: string } | { ok: false; code: string; reason: string };

export function checkPresentation(
  outcome: VerifiedOutcome,
  candidate: unknown,
  context?: { answeredQuestion?: string; originalPurpose?: string; directCommander?: boolean; projectRoot?: string },
): PresentationValidation {
  const parsed = presentationSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, code: "invalid_schema", reason: "Presentation did not match schema" };
  const text = parsed.data.text;
  if (
    outcome.findings.some((finding) => /process architecture/iu.test(finding)) &&
    /\b(?:processor|cpu|hardware) architecture\b/iu.test(text)
  )
    return {
      ok: false,
      code: "misstated_process_architecture",
      reason: "Presentation relabeled process architecture as hardware architecture",
    };
  if (context?.originalPurpose) {
    const missing = missingLookupFields(context.originalPurpose, text);
    if (missing.length) return { ok: false, code: "missing_requested_fields", reason: `Reply omitted ${missing.join(", ")}` };
  }
  // A count can stand alone. Keep list and path requirements for explicit requests
  // and keep citation, identifier and receipt checks for every answer.
  const purpose = context?.originalPurpose ?? "";
  const direct = context?.directCommander && outcome.workflowId === "commander";
  const countOnly = Boolean(direct && /\b(how many|count|number of|total)\b/iu.test(purpose) &&
    !/\b(list|names?|paths?|which|enumerate)\b/iu.test(purpose));
  const grounded = checkGroundedReply(text, outcome.findings, countOnly);
  if (!grounded.ok) return grounded;
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text))
    return { ok: false, code: "leaked_uuid", reason: "Presentation leaked an internal UUID" };
  const identifiers = [outcome.executionId, ...outcome.receiptIds, ...outcome.uncertainReceiptIds].filter((id) => id.length >= 8);
  if (identifiers.some((id) => text.toLowerCase().includes(id.toLowerCase())))
    return { ok: false, code: "leaked_identifier", reason: "Presentation leaked an internal identifier" };
  if (outcome.question && !text.includes(outcome.question.text))
    return { ok: false, code: "missing_question", reason: "Presentation omitted the required pending question" };
  if (
    outcome.findings.includes(RECYCLE_BIN_NOTICE) &&
    (!text.includes(RECYCLE_BIN_NOTICE) ||
      /\b(?:deleted from (?:the )?(?:trash|recycle bin)|permanently (?:deleted|removed|erased))\b/iu.test(text))
  )
    return { ok: false, code: "missing_recycle_bin_notice", reason: "Presentation omitted or contradicted the Recycle Bin notice" };
  if (
    !outcome.question &&
    context?.answeredQuestion &&
    !outcome.findings.some((finding) => repeatsAnsweredQuestion(finding, context.answeredQuestion!)) &&
    repeatsAnsweredQuestion(text, context.answeredQuestion)
  )
    return { ok: false, code: "repeated_answered_question", reason: "Presentation repeated an already settled question" };
  // A code search returns references as well as definitions. An implementation answer
  // can cite a file it actually opened using its full path or its project-relative path.
  const prefix = context?.projectRoot?.replace(/\/?$/u, "/");
  const citesInspectedSource = prefix && outcome.findings.some((finding) => {
    const path = /^File content of (.+?) lines \d+-\d+(?:, truncated)?:\n/u.exec(finding)?.[1];
    if (!path?.startsWith(prefix)) return false;
    return [path, path.slice(prefix.length)].some((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp("(?:^|[\\s\\x60\\x22'(\\[])" + escaped + "(?=$|[\\s:.,\\x60\\x22')\\]])", "u").test(text);
    });
  });
  const replyWords = new Set(text.toLowerCase().match(/[a-z0-9-]+/gu) ?? []);
  for (const finding of outcome.findings) {
    const write = confirmedWrite(finding);
    if (write && !text.includes(write.path))
      return { ok: false, code: "omitted_written_path", reason: "Presentation omitted the canonical written path" };
    if (write?.content !== undefined && !text.includes(write.content))
      return { ok: false, code: "mismatched_written_content", reason: "Presentation did not preserve the exact written content" };
    if (!countOnly && finding.startsWith(REGISTERED_PROJECTS)) {
      const aliases = finding
        .slice(REGISTERED_PROJECTS.length)
        .split("\n")
        .map((line) => line.split(" ", 1)[0])
        .filter((alias): alias is string => !!alias);
      if (aliases.some((alias) => !replyWords.has(alias.toLowerCase())))
        return { ok: false, code: "omitted_project_alias", reason: "Presentation omitted a listed project alias" };
    }
    if (!finding.startsWith(LISTED_PATHS) || citesInspectedSource) continue;
    if (direct && !/\b(paths?|locations?|where|filenames?|file names?)\b/iu.test(purpose) &&
        outcome.findings.some((entry) => entityInventory(entry))) continue;
    if (
      finding
        .slice(LISTED_PATHS.length)
        .split("\n")
        .some((path) => !text.includes(path))
    )
      return { ok: false, code: "omitted_listed_path", reason: "Presentation omitted a listed path" };
  }
  return { ok: true, text };
}

/** Admit phrasing that keeps the required question and leaks no diagnostic identifier. */
export function validatePresentation(
  outcome: VerifiedOutcome,
  candidate: unknown,
  context?: { answeredQuestion?: string; originalPurpose?: string },
): string | undefined {
  const checked = checkPresentation(outcome, candidate, context);
  return checked.ok ? checked.text : undefined;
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
  if (
    outcome.status === "failed" && !outcome.question && !outcome.uncertainReceiptIds.length &&
    outcome.receiptIds.length === 1 && outcome.errors.length === 1 && outcome.errors[0]?.code === "web_upstream_failed"
  )
    return "I couldn't verify that online. None of the configured search engines returned usable pages. Please try again later.";
  const status = {
    completed: "The requested work completed.",
    awaiting_input: "The workflow is waiting for your input.",
    partial: "Some work completed; the remaining work needs attention.",
    blocked: "The workflow could not complete.",
    failed: "The workflow stopped with an error.",
    cancelled: "You stopped the workflow. Completed effects are retained.",
  }[outcome.status];
  if (verifiedWebUrls(outcome.findings).length) {
    return [
      ...(outcome.status === "completed" ? [] : [status]),
      groundedFallback(outcome.findings),
      ...new Set(outcome.errors.map((error) => error.summary)),
      ...(outcome.uncertainReceiptIds.length ? ["Some dispatched effects are uncertain and will not be replayed."] : []),
      outcome.question?.text,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if (
    outcome.status === "completed" &&
    !outcome.question &&
    outcome.errors.length === 0 &&
    outcome.uncertainReceiptIds.length === 0 &&
    outcome.findings.length === 1
  ) {
    const platform = /^Operating system: ([^;.\n]{1,80}); process architecture: ([a-z0-9]{1,16})\.$/iu.exec(outcome.findings[0]!);
    if (platform) return `This machine runs ${platform[1]}; its process architecture is ${platform[2]}.`;
  }
  const lookupFindings = outcome.findings.map((finding) => finding.replace(/^Recorded result: /u, ""));
  // A failed lookup never reached synthesis; explain the interruption instead of copying its evidence.
  if (
    outcome.workflowId === "conversational" &&
    !["completed", "awaiting_input"].includes(outcome.status) &&
    lookupFindings.some((finding) => finding.startsWith(LISTED_PATHS) || finding.startsWith(FILE_EXCERPTS))
  ) {
    const paths = new Set(
      lookupFindings
        .filter((finding) => finding.startsWith(LISTED_PATHS))
        .flatMap((finding) => finding.slice(LISTED_PATHS.length).split("\n").filter(Boolean)),
    );
    const results = paths.size ? `I found **${paths.size} matching result${paths.size === 1 ? "" : "s"}**, but ` : "";
    const timedOut = outcome.errors.some((error) => /time limit|timed out|deadline/iu.test(error.summary));
    const explanation =
      outcome.status === "cancelled"
        ? `The lookup was cancelled${paths.size ? ` after returning **${paths.size} result${paths.size === 1 ? "" : "s"}**` : ""}.`
        : `${results}${timedOut ? "the lookup timed out" : "the lookup stopped"} before I could finish the answer.`;
    return [
      explanation.charAt(0).toUpperCase() + explanation.slice(1),
      ...(outcome.uncertainReceiptIds.length ? ["Some dispatched effects are uncertain. They will not be replayed automatically."] : []),
      outcome.question?.text,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [
    status,
    ...fallbackFindings(outcome.findings),
    ...outcome.errors.filter((error) => !outcome.findings.includes(error.summary)).map((error) => error.summary),
    ...(outcome.uncertainReceiptIds.length
      ? ["Some dispatched effects are uncertain. Inspect their receipts before retrying; they will not be replayed automatically."]
      : []),
    outcome.question?.text,
  ]
    .filter(Boolean)
    .join("\n\n");
}

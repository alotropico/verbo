import { AsyncLocalStorage } from "node:async_hooks";
import type { PreparationRequest, PreparedPackage } from "./contracts";

type Environment = {
  instant: string;
  localDate: string;
  timeZone: string;
  utcOffset: string;
  platform: NodeJS.Platform;
  locale: string;
  location: "unknown";
  provenance: "main-clock/os-configuration";
};
const current = new AsyncLocalStorage<{ snapshot: Environment; capturedAt: number; refresh: () => Environment }>();

export function captureEnvironment({
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
}: {
  now?: Date;
  timeZone?: string;
  locale?: string;
} = {}): Environment {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(now);
  const part = (name: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === name)!.value;
  return {
    instant: now.toISOString(),
    localDate: `${part("year")}-${part("month")}-${part("day")}`,
    timeZone,
    utcOffset: part("timeZoneName"),
    platform: process.platform,
    locale,
    location: "unknown",
    provenance: "main-clock/os-configuration",
  };
}

export function withTurnEnvironment<T>(snapshot: Environment, run: () => T, refresh = (): Environment => captureEnvironment()): T {
  return current.run({ snapshot, capturedAt: performance.now(), refresh }, run);
}

export function turnEnvironment(): Environment {
  const turn = current.getStore();
  if (turn && performance.now() - turn.capturedAt >= 60_000) {
    turn.snapshot = turn.refresh();
    turn.capturedAt = performance.now();
  }
  return turn?.snapshot ?? captureEnvironment();
}

/** Facts and antecedents are task data. They never confer action authority. */
export function groundInvocation(prepared: PreparedPackage, req: PreparationRequest): PreparedPackage {
  const environment = turnEnvironment();
  if (req.purpose === "writer" && req.attribution?.workflowId === "obsidian")
    return { ...prepared, instructions: prepared.instructions + "\nLocal date " + environment.localDate + ". Preserve explicit dates." };
  if (req.purpose === "conversational" && req.attribution?.stepId === "direct-reply" && !req.contentRefs?.length)
    return {
      ...prepared,
      instructions: prepared.instructions + `\nNow ${environment.instant} UTC, local ${environment.localDate} ${environment.timeZone} (${environment.utcOffset}). ${environment.locale}, ${environment.platform}. Respect explicit dates. Location unknown.`,
    };
  const references = "contentRefs" in req ? (req.contentRefs ?? []) : [];
  const task = prepared.task;
  const request = "request" in req ? req.request : task && typeof task === "object" && "request" in task ? String(task.request) : undefined;
  const isFollowUp =
    request && /^(?:search online|search the web|look (?:it|that) up|where should we save notes like that one)[.!?\s]*$/iu.test(request);
  const antecedents = isFollowUp ? references.filter((ref) => ref.excerpt.trim() !== request.trim()).slice(-2) : [];
  const resolvedTask = antecedents.length ? { request, antecedents, authority: "context only; no new permissions" } : undefined;
  const attach = (value: unknown): unknown => (resolvedTask && value && typeof value === "object" ? { ...value, resolvedTask } : value);
  return {
    ...prepared,
    instructions: prepared.instructions.includes("\n\nCurrent environment (main-owned;")
      ? prepared.instructions
      : `${prepared.instructions}\n\nCurrent environment (main-owned; overrides stale history/memory): ${JSON.stringify(environment)}\nExplicit historical dates and named jurisdictions in the user's request remain authoritative for that topic. Timezone and locale do not establish physical location. Use resolvedTask antecedents to interpret short follow-ups; do not invent a year or jurisdiction. Refresh time-sensitive evidence and distinguish retrieval time, source date, event date, forecasts and observed results.`,
    task: attach(task),
    ...(prepared.renderValue ? { renderValue: (history) => attach(prepared.renderValue!(history)) } : {}),
  };
}

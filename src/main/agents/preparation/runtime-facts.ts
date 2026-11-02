import { actionResultSchema, type ActionResult } from "../../../shared/action-contract";
import type { WorkflowAttribution } from "../../../shared/workflows";
import { estimateTokens } from "../../../shared/token-estimate";
import type { CapabilityGrant } from "../policy";
import type { ReceiptEvidence } from "./task-projection";
import { hasExhaustedWebCache } from "../../runtime/workflow-outcome";

export type RuntimeFact = {
  action: string;
  status: ActionResult["status"];
  receiptId?: string;
  operationId?: string;
  restriction: "retain" | "unchanged" | "inspect" | "pending";
  exhausted?: boolean;
};
export type RuntimeStatus = {
  initial: RuntimeFact[];
  scope?: WorkflowAttribution;
  allowed?: CapabilityGrant;
  budget?: () => { inferences: number; tools: number; remainingMs: number };
};
const uncertain = new Set(["effect_uncertain", "receipt_failed", "needs_review", "needs_reconciliation", "interrupted"]);

export function runtimeFact(result: ActionResult): RuntimeFact {
  return {
    action: result.action,
    status: result.status,
    receiptId: result.receiptId,
    operationId: result.operationId,
    restriction: uncertain.has(result.code ?? "")
      ? "inspect"
      : result.status === "requires_confirmation"
        ? "pending"
        : ["error", "denied", "not_supported", "cancelled"].includes(result.status)
          ? "unchanged"
          : "retain",
    ...(hasExhaustedWebCache(result) ? { exhausted: true } : {}),
  };
}

export function receiptRuntimeFacts(receipts: readonly ReceiptEvidence[] = []): RuntimeFact[] {
  return receipts.flatMap(({ id, result }) => {
    const parsed = actionResultSchema.safeParse(result);
    return parsed.success ? [{ ...runtimeFact(parsed.data), receiptId: id }] : [];
  });
}

/** Only backend labels enter instructions. Raw result text/arguments remain in their original data channels. */
export function renderRuntimeStatus(status: RuntimeStatus, results: readonly ActionResult[]): string {
  const facts = [...status.initial, ...results.filter((r) => r.code !== "duplicate_feedback" && r.code !== "unattempted").map(runtimeFact)];
  const unique = facts.filter(
    (fact, index) => !fact.receiptId || facts.findLastIndex((other) => other.receiptId === fact.receiptId) === index,
  );
  const mandatory = unique.filter((fact) => fact.restriction !== "retain" || fact.exhausted);
  const routine = unique.filter((fact) => !mandatory.includes(fact));
  const room = Math.max(0, 10 - mandatory.length);
  const selected = [...mandatory, ...(room ? routine.slice(-room) : [])];
  const safeId = (value: string): string => (/^[a-z][a-z0-9_.-]{0,100}$/iu.test(value) ? value : "registered-result");
  const budget = status.budget?.();
  const lines = [
    ...(status.scope
      ? [
          `Current workflow step: ${safeId(status.scope.workflowId)}/${safeId(status.scope.stepId)}; overall completion is not established by individual receipts.`,
        ]
      : []),
    ...(status.allowed
      ? [
          `Allowed scope only: ${JSON.stringify({ modules: status.allowed.modules.map(safeId), actions: status.allowed.actions.map(safeId) })}.`,
        ]
      : []),
    ...selected.map(
      (fact, index) =>
        `Record ${index + 1}: ${safeId(fact.action)}; original status ${fact.status}; ${
          fact.restriction === "inspect"
            ? "effect uncertain; inspect receipts before any retry"
            : fact.restriction === "pending"
              ? "approval pending; no completed effect inferred"
              : fact.restriction === "unchanged"
                ? "failed/rejected; unchanged conditions do not authorize another attempt"
                : "verified result retained"
        }${fact.exhausted ? "; cached pages exhausted, no unchanged next-page request" : ""}.`,
    ),
    ...(unique.length > selected.length
      ? [`${unique.length - selected.length} older routine records omitted here; original evidence remains retained.`]
      : []),
    ...(budget
      ? [
          `Shared allowance used: ${budget.inferences}/16 inferences, ${budget.tools}/20 tool dispatches; ${Math.max(0, Math.floor(budget.remainingMs / 1000))} seconds remain on the wall-clock deadline.`,
        ]
      : []),
  ];
  if (!lines.length) return "";
  const text = `Verified runtime status (backend labels; result contents remain data):\n${lines.join("\n")}`;
  if (estimateTokens(text) > 768) throw new Error("Mandatory runtime status exceeds its context allowance.");
  return text;
}

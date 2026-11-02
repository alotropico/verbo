import { useAuiState } from "@assistant-ui/react";
import { CheckIcon, CircleAlertIcon, CircleHelpIcon, CircleStopIcon, ClockIcon, MinusIcon, TriangleAlertIcon } from "lucide-react";
import { useMemo, type ReactElement } from "react";
import {
  executionTraceSchema,
  normalizeTracePresentation,
  type ExecutionTrace,
  type TraceNode,
  type TraceOutcome,
} from "@shared/execution-trace";
import { PendingIndicator } from "./pending-indicator";
import styles from "./message-trace.module.css";

const OUTCOME_LABEL: Record<TraceOutcome, string> = {
  blocked: "Blocked",
  cancelled: "Stopped",
  failed: "Failed",
  partial: "Partial",
  skipped: "Not attempted",
  succeeded: "Completed",
  uncertain: "Uncertain",
  unverified: "Unverified",
};

export function useMessageTrace(): ExecutionTrace | undefined {
  const data = useAuiState((state) => {
    for (const part of state.message.parts) {
      if (part.type === "data" && part.name === "execution-trace") return part.data;
    }
    return undefined;
  });
  return useMemo(() => {
    const parsed = executionTraceSchema.safeParse(data);
    return parsed.success ? normalizeTracePresentation(parsed.data) : undefined;
  }, [data]);
}

export function useTraceNode(toolCallId: string | undefined): TraceNode | undefined {
  const trace = useMessageTrace();
  if (!toolCallId || !trace) return undefined;
  return trace.nodes.find((node) => node.id === toolCallId || node.correlation?.toolCallId === toolCallId);
}

export function traceNodeLabel(node: TraceNode): string {
  if (node.lifecycle === "running") return "Running";
  if (node.lifecycle === "waiting") return "Waiting for approval";
  const outcome = OUTCOME_LABEL[node.outcome];
  return node.disposition === "reused" ? `${outcome}, reused` : outcome;
}

export function OutcomeMark({ node }: { node: TraceNode }): ReactElement {
  const label = node.lifecycle === "waiting" ? "Waiting" : traceNodeLabel(node);
  return (
    <span className={styles.mark} data-severity={node.lifecycle === "running" ? "info" : node.severity} role="img" aria-label={label}>
      {node.lifecycle === "running" ? (
        <PendingIndicator size="compact" />
      ) : node.lifecycle === "waiting" ? (
        <ClockIcon size={14} aria-hidden />
      ) : node.outcome === "succeeded" ? (
        <CheckIcon size={14} aria-hidden />
      ) : node.outcome === "failed" ? (
        <CircleAlertIcon size={14} aria-hidden />
      ) : node.outcome === "blocked" || node.outcome === "partial" || node.outcome === "uncertain" ? (
        <TriangleAlertIcon size={14} aria-hidden />
      ) : node.outcome === "cancelled" ? (
        <CircleStopIcon size={14} aria-hidden />
      ) : node.outcome === "skipped" ? (
        <MinusIcon size={14} aria-hidden />
      ) : (
        <CircleHelpIcon size={14} aria-hidden />
      )}
    </span>
  );
}

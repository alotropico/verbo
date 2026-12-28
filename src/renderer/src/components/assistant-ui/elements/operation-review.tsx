import { useEffect, useState, type ReactElement } from "react";
import { Button } from "@mantine/core";
import { useAui } from "@assistant-ui/react";
import type { ActionResult } from "@shared/action-contract";
import { operationInventoryLine, type OperationReview, type OperationReviewFailure } from "@shared/file-mutation";
import { StatusMessage } from "@/components/StatusMessage";
import { refreshOperationHistory } from "@/runtime/refresh-operation-history";
import styles from "./operation-review.module.css";

type ReviewResponse = OperationReview | OperationReviewFailure;

function readResult(result: unknown): ActionResult | null {
  const value = typeof result === "string" ? parseJson(result) : result && typeof result === "object" ? result : null;
  if (!value || typeof value !== "object" || !("operationId" in value)) return null;
  return value as ActionResult;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function threadIdFrom(result: ActionResult): string | null {
  const detail = result.detail ? parseJson(result.detail) : null;
  if (!detail || typeof detail !== "object" || !("threadId" in detail)) return null;
  const threadId = detail.threadId;
  return typeof threadId === "string" ? threadId : null;
}

export function OperationReviewCard({ result }: { result: unknown }): ReactElement | null {
  const action = readResult(result);
  const operationId = action?.operationId;
  const threadId = action ? threadIdFrom(action) : null;
  if (!action || !operationId) return null;
  return <OperationReview key={`${operationId}:${threadId ?? ""}`} action={action} operationId={operationId} threadId={threadId} />;
}

function OperationReview({
  action,
  operationId,
  threadId,
}: {
  action: ActionResult;
  operationId: string;
  threadId: string | null;
}): ReactElement {
  const aui = useAui();
  const [review, setReview] = useState<ReviewResponse | null>(null);
  const [receipt, setReceipt] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!operationId || !threadId || !window.verbo?.operations) return;
    let cancelled = false;
    void window.verbo.operations
      .review({ operationId, threadId })
      .then((next) => {
        if (!cancelled) {
          setReview(next);
          if (!next.ok) setError(next.summary);
        }
      })
      .catch(() => {
        if (!cancelled) setError("The stored plan could not be read.");
      });
    return () => {
      cancelled = true;
    };
  }, [operationId, threadId]);

  const shown = review && review.ok ? review : null;
  const waiting = action.status === "requires_confirmation" && !receipt && shown?.status === "pending";
  const decided = async (next: ActionResult | OperationReviewFailure): Promise<void> => {
    if (!("status" in next)) {
      setError(next.summary);
      return;
    }
    setReceipt(next);
    if (!threadId || next.status === "requires_confirmation") return;
    try {
      await refreshOperationHistory(
        {
          threadId: () => aui.threadListItem.getState().remoteId,
          state: () => aui.thread.getState(),
          replace: (repository) => aui.thread.import(repository),
        },
        threadId,
        (id) => window.verbo.storage.loadMessages(id),
      );
    } catch {
      setError("The operation was decided, but the conversation could not be refreshed. Reopen it to load the saved result.");
    }
  };

  return (
    <section className={styles.card} aria-label="File operation">
      <p className={styles.summary}>{receipt?.summary ?? shown?.summary ?? action.summary}</p>
      {shown ? <p className={styles.summary}>{operationInventoryLine(shown)}</p> : null}
      {shown && shown.status !== "pending" && !receipt ? (
        <StatusMessage display="plain" size="xs" tone="info">
          This operation is {shown.status}.
        </StatusMessage>
      ) : null}
      {shown?.risks.map((risk) => (
        <StatusMessage display="plain" key={risk} size="xs" tone="warning">
          {risk}
        </StatusMessage>
      ))}
      {shown && shown.items.length > 0 ? (
        <ul className={styles.list}>
          {shown.items.map((item) => (
            <li className={styles.item} key={item.index}>
              <span>
                {item.kind} {item.from ?? item.to}
                {item.to && item.from ? ` -> ${item.to}` : ""}
              </span>
              {item.diff ? <pre className={styles.diff}>{item.diff}</pre> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <StatusMessage display="plain" size="xs" tone="error">
          {error}
        </StatusMessage>
      ) : null}
      {waiting && window.verbo?.operations ? (
        <div className={styles.actions}>
          <Button
            loading={busy === "deny"}
            disabled={busy !== null}
            variant="default"
            onClick={() => {
              if (!operationId || !threadId) return;
              setBusy("deny");
              setError(null);
              void window.verbo.operations
                .confirm({ operationId, threadId, decision: "deny" })
                .then(decided)
                .catch(() => setError("Confirmation did not finish."))
                .finally(() => setBusy(null));
            }}
          >
            Deny
          </Button>
          <Button
            loading={busy === "approve"}
            disabled={busy !== null}
            onClick={() => {
              if (!operationId || !threadId) return;
              setBusy("approve");
              setError(null);
              void window.verbo.operations
                .confirm({ operationId, threadId, decision: "approve" })
                .then(decided)
                .catch(() => setError("Confirmation did not finish."))
                .finally(() => setBusy(null));
            }}
          >
            Approve
          </Button>
        </div>
      ) : null}
      {waiting && !window.verbo?.operations ? (
        <StatusMessage display="plain" size="sm" tone="info">
          Confirmation opens in the app window.
        </StatusMessage>
      ) : null}
    </section>
  );
}

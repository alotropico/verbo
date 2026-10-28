import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCaseEnv, COVERAGE_THREAD, type CaseEnv } from "../capabilities/coverage-cases";
import { appendStoredMessage, loadThreadHistory } from "../db/history";
import { recordTurnEvent, expandHistoryWithTurnEvents } from "../db/turn-events";
import { reviewOperation, decideOperation } from "../files/mutation-plan";
import type { ActionResult } from "../../shared/action-contract";
import type { ExecutionTrace } from "../../shared/execution-trace";
import { createTurnController, type TurnEnvelope } from "./controller";
import { settleRecoveredApprovalProjection } from "./interrupted-turns";
import { closeLiveTurn } from "./turn-session";
import { createTurnDispatcher } from "./turn-dispatcher";

const environments: CaseEnv[] = [];
afterEach(async () => {
  closeLiveTurn("interrupted-turn");
  for (const env of environments.splice(0)) await env.dispose();
});

async function pendingFixture(): Promise<{ env: CaseEnv; envelope: TurnEnvelope; operation: ActionResult }> {
  const env = createCaseEnv("interrupted-approval");
  environments.push(env);
  env.registerScope();
  writeFileSync(join(env.scopeDir, "draft.md"), "draft text");
  const args = { path: "scope:/draft.md", mode: "replace", find: "draft", replace: "final", expectedMatches: 1 };
  const operation = await env.invoke("files.edit", args);
  expect(operation.status).toBe("requires_confirmation");
  const envelope: TurnEnvelope = {
    turnId: "interrupted-turn",
    threadId: COVERAGE_THREAD,
    userMessageId: "request",
    assistantMessageId: "interrupted-reply",
    text: "Replace draft with final.",
    attachmentIds: [],
    source: "typed",
    admission: "immediate",
  };
  appendStoredMessage(env.database, COVERAGE_THREAD, undefined, {
    id: "request",
    role: "user",
    content: [{ type: "text", text: envelope.text }],
  });
  const record = (seq: number, kind: Parameters<typeof recordTurnEvent>[1]["kind"], payload: unknown): void =>
    recordTurnEvent(env.database, {
      id: `${envelope.turnId}:${seq}`,
      turnId: envelope.turnId,
      threadId: envelope.threadId,
      messageId: envelope.assistantMessageId,
      seq,
      kind,
      payload,
    });
  record(1, "admission", envelope);
  record(2, "assistant_tools", {
    content: "",
    toolCalls: [{ id: "edit-call", name: "actions.invoke", arguments: { name: "files.edit", args } }],
  });
  record(3, "tool_result", { toolName: "actions.invoke", toolCallId: "edit-call", content: JSON.stringify(operation) });
  return { env, envelope, operation };
}

describe("durable interrupted-turn recovery", () => {
  it.each(["approve", "deny"] as const)(
    "restores a pending card, applies %s once and persists its decided result",
    async (decision) => {
      const { env, envelope, operation } = await pendingFixture();
      const work = vi.fn(async () => ({ stop: "completed" as const }));
      const controller = createTurnController({ database: env.database, dispatcher: createTurnDispatcher(env.database), work });
      controller.recoverFinalizations();
      controller.recoverFinalizations();
      const history = loadThreadHistory(env.database, COVERAGE_THREAD);
      const replies = history.messages.filter((item) => item.message.id === envelope.assistantMessageId);
      expect(replies).toHaveLength(1);
      const parts = replies[0]!.message.content as { type: string; result?: ActionResult }[];
      const approval = parts.find((part) => part.type === "tool-call")!.result!;
      expect(approval.status).toBe("requires_confirmation");
      expect(JSON.parse(approval.detail!).threadId).toBe(COVERAGE_THREAD);
      const restoredTrace = (parts.find((part) => "name" in part && part.name === "execution-trace") as unknown as { data: ExecutionTrace })
        .data;
      expect(restoredTrace.turnId).toBe(envelope.turnId);
      expect(restoredTrace.readiness).toBe("ready");
      expect(restoredTrace.summary.state).toBe("finished");
      expect(restoredTrace.summary.workMs).toBeUndefined();
      expect(restoredTrace.nodes.find((node) => node.correlation?.toolCallId === "edit-call")?.lifecycle).toBe("waiting");
      expect(work).not.toHaveBeenCalled();
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
      const review = reviewOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD });
      expect(review.ok && review.status).toBe("pending");
      const decided = await decideOperation({
        database: env.database,
        operationId: operation.operationId!,
        threadId: COVERAGE_THREAD,
        decision,
      });
      settleRecoveredApprovalProjection(env.database, operation.operationId!, COVERAGE_THREAD, decided);
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe(decision === "approve" ? "final text" : "draft text");
      const reloaded = loadThreadHistory(env.database, COVERAGE_THREAD).messages.find(
        (item) => item.message.id === envelope.assistantMessageId,
      )!;
      const settledParts = reloaded.message.content as { type: string; result?: ActionResult }[];
      expect(settledParts.find((part) => part.type === "tool-call")!.result!.status).not.toBe("requires_confirmation");
      const settledTrace = (
        settledParts.find((part) => "name" in part && part.name === "execution-trace") as unknown as { data: ExecutionTrace }
      ).data;
      expect(settledTrace.readiness).toBe("ready");
      expect(settledTrace.nodes.find((node) => node.correlation?.toolCallId === "edit-call")?.lifecycle).toBe("finished");
      expect(settledTrace.nodes.some((node) => node.reasonCategory === "approval" || node.lifecycle === "running")).toBe(false);
      const context = expandHistoryWithTurnEvents(env.database, [{ id: envelope.assistantMessageId, role: "assistant", content: "" }]);
      expect(context.filter((item) => item.role === "tool")).toHaveLength(1);
      expect(JSON.stringify(context)).not.toContain('"status":"requires_confirmation"');
      const repeated = await decideOperation({
        database: env.database,
        operationId: operation.operationId!,
        threadId: COVERAGE_THREAD,
        decision: "approve",
      });
      expect(repeated.status).not.toBe("success");
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe(decision === "approve" ? "final text" : "draft text");
    },
    60_000,
  );

  it("refuses foreign-thread decisions without changing the recovered operation", async () => {
    const { env, operation } = await pendingFixture();
    createTurnController({ database: env.database, dispatcher: createTurnDispatcher(env.database), work: vi.fn() }).recoverFinalizations();
    const result = await decideOperation({
      database: env.database,
      operationId: operation.operationId!,
      threadId: "other-thread",
      decision: "approve",
    });
    expect(result.status).not.toBe("success");
    expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
  }, 60_000);

  it("keeps a failed recovery save pending without running work or effects", async () => {
    const { env, operation } = await pendingFixture();
    const work = vi.fn(async () => ({ stop: "completed" as const }));
    const controller = createTurnController({
      database: env.database,
      dispatcher: createTurnDispatcher(env.database),
      work,
      save: () => {
        throw new Error("fixture disk full");
      },
    });
    controller.recoverFinalizations();
    expect(work).not.toHaveBeenCalled();
    expect(loadThreadHistory(env.database, COVERAGE_THREAD).messages.some((item) => item.message.id === "interrupted-reply")).toBe(false);
    expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
    expect(reviewOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD }).ok).toBe(true);
  }, 60_000);
});

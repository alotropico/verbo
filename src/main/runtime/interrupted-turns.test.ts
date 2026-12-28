import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCaseEnv, COVERAGE_THREAD, type CaseEnv } from "../capabilities/coverage-cases";
import { appendStoredMessage, loadThreadHistory } from "../db/history";
import { recordTurnEvent, expandHistoryWithTurnEvents } from "../db/turn-events";
import { reviewOperation, decideOperation } from "../files/mutation-plan";
import type { ActionResult } from "../../shared/action-contract";
import type { ExecutionTrace } from "../../shared/execution-trace";
import { projectExecutionStory } from "../../shared/execution-story";
import { createTurnController, type TurnEnvelope, type TurnWork } from "./controller";
import { settleRecoveredApprovalProjection } from "./interrupted-turns";
import { closeLiveTurn, requestTurnCancel } from "./turn-session";
import { resolveApproval, waitForApproval } from "./approval-wait";
import { createTurnDispatcher } from "./turn-dispatcher";

const environments: CaseEnv[] = [];
afterEach(async () => {
  closeLiveTurn("interrupted-turn");
  for (const env of environments.splice(0)) await env.dispose();
});

async function pendingFixture(queued = false, recorded = true): Promise<{ env: CaseEnv; envelope: TurnEnvelope; operation: ActionResult }> {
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
  if (queued) {
    const dispatcher = createTurnDispatcher(env.database);
    const item = dispatcher.enqueue({ threadId: COVERAGE_THREAD, text: envelope.text, branchAnchor: null, source: "typed" });
    if (!item.ok) throw new Error(item.summary);
    envelope.queueItemId = item.item.id;
    expect(dispatcher.begin({ queueItemId: item.item.id, threadId: COVERAGE_THREAD, turnId: envelope.turnId }).ok).toBe(true);
    dispatcher.awaitApproval(envelope.turnId);
  }
  if (!recorded) return { env, envelope, operation };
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
  it.each(["approve", "deny"] as const)("preserves cancellation after a later approval decision: %s", async (decision) => {
    const { env, envelope, operation } = await pendingFixture(false, false);
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => { ready = resolve; });
    const controller = createTurnController({ database: env.database, dispatcher: createTurnDispatcher(env.database),
      work: async ({ emit, signal }) => {
        emit({ type: "tools", content: "", calls: [{ id: "edit-call", name: "actions.invoke", arguments: {} }] });
        emit({ type: "tool_result", toolCallId: "edit-call", name: "actions.invoke", args: {}, result: operation });
        const approval = waitForApproval(operation.operationId!, envelope.turnId, signal);
        ready();
        await approval;
        return { stop: "completed" };
      } });
    const run = controller.admitTurn(envelope, () => undefined);
    await waiting;
    expect(requestTurnCancel(envelope.turnId)).toBe(true);
    await run.completion;
    const decided = await decideOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD, decision });
    expect(decided, JSON.stringify(decided)).toMatchObject({ status: decision === "approve" ? "success" : "denied" });
    expect(resolveApproval(operation.operationId!, decided)).toBe(false);
    controller.settleRecoveredApproval(operation.operationId!, COVERAGE_THREAD, decided);
    const final = env.database.prepare("SELECT payload_json FROM turn_events WHERE id=?").get(`${envelope.turnId}:saved`)!;
    expect(JSON.parse(String(final.payload_json)).stop).toBe("cancelled");
    const saved = loadThreadHistory(env.database, COVERAGE_THREAD).messages.find((item) => item.message.id === envelope.assistantMessageId)!;
    const parts = saved.message.content as { type: string; name?: string; data?: ExecutionTrace; result?: ActionResult }[];
    expect(parts.find((part) => part.type === "tool-call")?.result?.status).toBe(decision === "approve" ? "success" : "denied");
    const trace = parts.find((part) => part.name === "execution-trace")!.data!;
    expect(trace.nodes.find((node) => node.kind === "reply")?.outcome).toBe("cancelled");
    expect(trace.nodes.some((node) => node.reasonCode === "turn_interrupted")).toBe(false);
    expect(projectExecutionStory(trace).verdict).toMatchObject({ verdict: "Stopped", reason: "user stopped" });
  }, 60_000);
  it.each([
    { decision: "approve" as const, handoff: "live" },
    { decision: "deny" as const, handoff: "live" },
    { decision: "approve" as const, handoff: "restart" },
    { decision: "deny" as const, handoff: "restart" },
  ])(
    "reconciles a persisted $decision through $handoff handoff and runs later work without replay",
    async ({ decision, handoff }) => {
      const { env, envelope, operation } = await pendingFixture(true);
      const dispatcher = createTurnDispatcher(env.database);
      dispatcher.recover();
      const work = vi.fn<TurnWork>(async ({ emit }) => {
        const result = await env.invoke("environment.platform", {});
        expect(result.status).toBe("success");
        emit({ type: "delta", text: result.summary });
        return { stop: "completed" };
      });
      const controller = createTurnController({ database: env.database, dispatcher, work });
      controller.recoverFinalizations();
      expect(work).not.toHaveBeenCalled();
      const next = dispatcher.enqueue({ threadId: COVERAGE_THREAD, text: "Read platform after recovery", branchAnchor: envelope.assistantMessageId, source: "typed" });
      if (!next.ok) throw new Error(next.summary);
      expect(dispatcher.claim(COVERAGE_THREAD).item).toBeNull();
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
      const decided = await decideOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD, decision });
      if (handoff === "live") controller.settleRecoveredApproval(operation.operationId!, COVERAGE_THREAD, decided);
      else {
        // Persist without the callback, as a crash between the two durable stages would.
        settleRecoveredApprovalProjection(env.database, operation.operationId!, COVERAGE_THREAD, decided);
        controller.recoverFinalizations();
      }
      const original = env.database.prepare("SELECT status,released FROM queued_turns WHERE id=?").get(envelope.queueItemId!);
      expect(original).toMatchObject({ status: "interrupted", released: 1 });
      expect(dispatcher.claim(COVERAGE_THREAD).item?.id).toBe(next.item.id);
      controller.recoverFinalizations();
      expect(work).not.toHaveBeenCalled();
      const bytes = readFileSync(join(env.scopeDir, "draft.md"), "utf8");
      expect(bytes).toBe(decision === "approve" ? "final text" : "draft text");
      await controller.admitTurn({
        turnId: "after-recovery", threadId: COVERAGE_THREAD, queueItemId: next.item.id,
        userMessageId: "next-user", assistantMessageId: "next-reply", branchAnchor: envelope.assistantMessageId,
        source: "typed", admission: "promoted", text: next.item.text, attachmentIds: [],
      }, () => undefined).completion;
      expect(work).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe(bytes);
      expect(dispatcher.snapshot(COVERAGE_THREAD).items).toEqual([]);
      const anotherRestart = createTurnDispatcher(env.database);
      anotherRestart.recover();
      createTurnController({ database: env.database, dispatcher: anotherRestart, work }).recoverFinalizations();
      expect(work).toHaveBeenCalledTimes(1);
      expect(anotherRestart.snapshot(COVERAGE_THREAD).hold).toBe(false);
      expect(anotherRestart.snapshot(COVERAGE_THREAD).items).toEqual([]);
    },
    60_000,
  );

  it.each(["pending", "partial", "uncertain", "mismatched"] as const)(
    "keeps recovered work blocked for a %s receipt",
    async (kind) => {
      const { env, envelope, operation } = await pendingFixture(true);
      const dispatcher = createTurnDispatcher(env.database);
      dispatcher.recover();
      const controller = createTurnController({ database: env.database, dispatcher, work: vi.fn() });
      controller.recoverFinalizations();
      const result: ActionResult = kind === "pending" ? operation : {
        ...operation,
        status: kind === "partial" ? "partial" : "success",
        ...(kind === "uncertain" ? { code: "effect_uncertain" } : {}),
        ...(kind === "mismatched" ? { operationId: "foreign-operation" } : {}),
      };
      controller.settleRecoveredApproval(operation.operationId!, COVERAGE_THREAD, result);
      controller.recoverFinalizations();
      expect(env.database.prepare("SELECT released FROM queued_turns WHERE id=?").get(envelope.queueItemId!)?.released).toBe(0);
      expect(dispatcher.snapshot(COVERAGE_THREAD).hold).toBe(true);
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
    }, 60_000,
  );

  it("does not release the queue if persisting a decided projection fails", async () => {
    const { env, envelope, operation } = await pendingFixture(true);
    const dispatcher = createTurnDispatcher(env.database);
    dispatcher.recover();
    const controller = createTurnController({ database: env.database, dispatcher, work: vi.fn() });
    controller.recoverFinalizations();
    const decided = await decideOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD, decision: "approve" });
    env.database.exec("CREATE TEMP TRIGGER fail_projection BEFORE UPDATE OF content_json ON messages BEGIN SELECT RAISE(FAIL, 'fixture projection save failure'); END");
    expect(() => controller.settleRecoveredApproval(operation.operationId!, COVERAGE_THREAD, decided)).toThrow("fixture projection save failure");
    env.database.exec("DROP TRIGGER fail_projection");
    controller.recoverFinalizations();
    expect(env.database.prepare("SELECT released FROM queued_turns WHERE id=?").get(envelope.queueItemId!)?.released).toBe(0);
    expect(dispatcher.snapshot(COVERAGE_THREAD).hold).toBe(true);
    expect(env.database.prepare("SELECT COUNT(*) AS count FROM turn_events WHERE id=?").get(`${envelope.turnId}:approval-settled:${operation.operationId}`)?.count).toBe(0);
    expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("final text");
  }, 60_000);

  it.each(["another pending approval", "mismatched finalization"] as const)(
    "does not release interrupted work with %s",
    async (kind) => {
      const { env, envelope, operation } = await pendingFixture(true);
      const dispatcher = createTurnDispatcher(env.database); dispatcher.recover();
      const controller = createTurnController({ database: env.database, dispatcher, work: vi.fn() });
      controller.recoverFinalizations();
      const decided = await decideOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD, decision: "approve" });
      settleRecoveredApprovalProjection(env.database, operation.operationId!, COVERAGE_THREAD, decided);
      if (kind === "another pending approval") {
        const row = env.database.prepare("SELECT payload_json FROM turn_events WHERE turn_id=? AND kind='finalization' AND json_extract(payload_json,'$.state')='saved'").get(envelope.turnId)!;
        const final = JSON.parse(String(row.payload_json)) as { content: unknown[] };
        final.content.push({ type: "tool-call", toolCallId: "other-pending", toolName: "actions.invoke", result: { ...operation, operationId: "other-operation" } });
        env.database.prepare("UPDATE turn_events SET payload_json=json_set(payload_json,'$.content',json(?)) WHERE turn_id=? AND kind='finalization'").run(JSON.stringify(final.content), envelope.turnId);
      } else {
        env.database.prepare("UPDATE turn_events SET payload_json=json_set(payload_json,'$.envelope.queueItemId','foreign-queue') WHERE turn_id=? AND kind='finalization'").run(envelope.turnId);
      }
      controller.recoverFinalizations();
      expect(env.database.prepare("SELECT released FROM queued_turns WHERE id=?").get(envelope.queueItemId!)?.released).toBe(0);
      expect(dispatcher.snapshot(COVERAGE_THREAD).hold).toBe(true);
    }, 60_000,
  );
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
      const review = await reviewOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD });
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
      expect(projectExecutionStory(settledTrace).verdict).toMatchObject({ verdict: "Incomplete", reason: "interrupted by restart" });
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
    const { env, envelope, operation } = await pendingFixture(true);
    const dispatcher = createTurnDispatcher(env.database); dispatcher.recover();
    const controller = createTurnController({ database: env.database, dispatcher, work: vi.fn() });
    controller.recoverFinalizations();
    const result = await decideOperation({
      database: env.database,
      operationId: operation.operationId!,
      threadId: "other-thread",
      decision: "approve",
    });
    controller.settleRecoveredApproval(operation.operationId!, "other-thread", result);
    expect(result.status).not.toBe("success");
    expect(env.database.prepare("SELECT released FROM queued_turns WHERE id=?").get(envelope.queueItemId!)?.released).toBe(0);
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
    expect((await reviewOperation({ database: env.database, operationId: operation.operationId!, threadId: COVERAGE_THREAD })).ok).toBe(true);
  }, 60_000);
});

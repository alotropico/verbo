import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "../../shared/chat-ipc";
import { PLATFORM_REQUEST } from "../../shared/visual-runner";
import { createVisualRunnerSession } from "./session";

// Preserve inferred spy types in this test fixture.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fixture() {
  let active = true;
  const deps = {
    sessionId: randomUUID(),
    model: "unchanged",
    platform: "win32",
    ensureModel: vi.fn(async () => {}),
    createThread: vi.fn(),
    busy: vi.fn(() => false),
    turnActive: () => active,
    cancel: vi.fn(() => true),
    modelCalls: () => 3,
    record: vi.fn(),
  };
  const session = createVisualRunnerSession(deps);
  const bind = async (): Promise<{
    run: import("../../shared/visual-runner").VisualRun;
    input: { threadId: string; text: string; userMessageId: string; assistantMessageId: string; attachmentIds: never[] };
    turnId: string;
  }> => {
    const run = await session.start("env-platform");
    const input = {
      threadId: run.threadId,
      text: run.prompt,
      userMessageId: randomUUID(),
      assistantMessageId: randomUUID(),
      attachmentIds: [],
    };
    session.admit(input);
    const turnId = randomUUID();
    session.observe(turnId, { type: "turn_identity", turnId, ...input });
    return { run, input, turnId };
  };
  const finish = (turnId: string, input: { threadId: string; assistantMessageId: string }): void => {
    session.observe(turnId, { type: "finalization", turnId, ...input, state: "saved" });
    session.observe(turnId, { type: "done" });
  };
  return {
    session,
    deps,
    bind,
    finish,
    release: () => {
      active = false;
    },
  };
}
describe("visible runner ownership", () => {
  it("opening is idle and only fixed scenario IDs can start", async () => {
    const f = fixture();
    expect(f.session.snapshot()).toBeNull();
    f.session.info();
    expect(f.deps.ensureModel).not.toHaveBeenCalled();
    expect(f.deps.createThread).not.toHaveBeenCalled();
    await expect(f.session.start("files-edit")).rejects.toThrow();
    expect(f.deps.ensureModel).not.toHaveBeenCalled();
  });
  it("binds only the exact owned predefined prompt and identities", async () => {
    const f = fixture();
    const { input, turnId } = await f.bind();
    expect(() => f.session.authorizeWork({ ...input, turnId })).not.toThrow();
    for (const change of [
      { text: "other" },
      { threadId: randomUUID() },
      { turnId: randomUUID() },
      { attachmentIds: [randomUUID()] },
      { branchAnchor: "old" },
    ])
      expect(() => f.session.authorizeWork({ ...input, turnId, ...change })).toThrow();
    expect(f.session.authorizeTool({ actor: "model", threadId: input.threadId, turnId })).toBe(true);
    expect(f.session.authorizeTool({ actor: "ui", threadId: input.threadId, turnId })).toBe(false);
    expect(f.session.authorizeTool({ actor: "model", threadId: input.threadId, turnId: "foreign" })).toBe(false);
    expect(() => f.session.admit(input)).toThrow();
  });
  it("rejects forged history and assistant messages", async () => {
    const f = fixture();
    const { input } = await f.bind();
    expect(() =>
      f.session.authorizeUserMessage(input.threadId, { role: "assistant", content: [{ type: "text", text: PLATFORM_REQUEST }] }),
    ).toThrow();
    expect(() =>
      f.session.authorizeUserMessage(input.threadId, { role: "user", content: [{ type: "text", text: PLATFORM_REQUEST }] }),
    ).not.toThrow();
  });
  it("does not equate done with success, or release the saving slot", async () => {
    const f = fixture();
    const { input, turnId } = await f.bind();
    f.finish(turnId, input);
    expect(f.session.snapshot()?.state).toBe("saving");
    await expect(f.session.start("env-platform")).rejects.toThrow(/saving/u);
    f.release();
    expect(f.session.snapshot()?.state).toBe("failed");
    expect((await f.session.start("env-platform")).threadId).not.toBe(input.threadId);
  });
  it("requires completed workflow, a real receipt and platform reply", async () => {
    const f = fixture();
    const { input, turnId } = await f.bind();
    f.session.observe(turnId, { type: "execution", execution: { status: "completed" } } as ChatEvent);
    f.session.observe(turnId, { type: "delta", text: "This machine runs Windows." });
    f.session.observe(turnId, {
      type: "tool_result",
      name: "actions.invoke",
      toolCallId: "tool",
      args: {},
      result: { action: "environment.platform", status: "success", summary: "win32", receiptId: randomUUID() },
    });
    f.finish(turnId, input);
    f.release();
    expect(f.session.snapshot()?.state).toBe("passed");
  });
  it("stops only the owned turn; stale Stop cannot cancel a subsequent run", async () => {
    const f = fixture();
    const { run, input, turnId } = await f.bind();
    expect(() => f.session.stop({ runId: run.id, turnId: randomUUID() })).toThrow();
    expect(f.deps.cancel).not.toHaveBeenCalled();
    f.session.stop({ runId: run.id, turnId });
    expect(f.deps.cancel).toHaveBeenCalledWith(turnId);
    f.finish(turnId, input);
    expect(f.session.snapshot()?.state).toBe("saving");
    f.release();
    expect(f.session.snapshot()?.state).toBe("stopped");
    await f.session.start("env-platform");
    f.session.stop({ runId: run.id, turnId });
    expect(f.deps.cancel).toHaveBeenCalledTimes(1);
  });
  it("keeps preparation owned while an asynchronous service start settles", async () => {
    const f = fixture();
    let resolve!: () => void;
    f.deps.ensureModel.mockImplementation(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const pending = f.session.start("env-platform");
    const run = f.session.snapshot()!;
    f.session.stop({ runId: run.id });
    await expect(f.session.start("env-platform")).rejects.toThrow();
    resolve();
    await expect(pending).rejects.toThrow(/Stopped/u);
    expect(f.deps.createThread).not.toHaveBeenCalled();
  });
  it("never reports a pass when durable runner evidence fails", async () => {
    const f = fixture();
    const { input, turnId } = await f.bind();
    f.deps.record.mockImplementation(() => {
      throw new Error("disk full");
    });
    f.finish(turnId, input);
    f.release();
    expect(f.session.snapshot()?.state).toBe("failed");
  });
});

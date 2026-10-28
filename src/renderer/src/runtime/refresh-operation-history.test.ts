import { describe, expect, it, vi } from "vitest";
import { refreshOperationHistory } from "./refresh-operation-history";

const history = {
  messages: [{ parentId: null, message: { id: "saved-reply", role: "assistant", content: [{ type: "text", text: "Decided result" }] } }],
  headId: "saved-reply",
};

describe("refreshing a recovered operation decision", () => {
  it("imports the saved branch without starting a run or changing composer state", async () => {
    const messages: unknown[] = [];
    const replace = vi.fn();
    const load = vi.fn(async () => history);
    await refreshOperationHistory({ threadId: () => "thread", state: () => ({ isRunning: false, messages }), replace }, "thread", load);
    expect(load).toHaveBeenCalledExactlyOnceWith("thread");
    expect(replace).toHaveBeenCalledOnce();
    expect(replace.mock.calls[0]![0]).toMatchObject({ headId: "saved-reply" });
  });

  it("leaves live streams and another conversation to their own runtime", async () => {
    const load = vi.fn(async () => history);
    const replace = vi.fn();
    await refreshOperationHistory({ threadId: () => "thread", state: () => ({ isRunning: true, messages: [] }), replace }, "thread", load);
    await refreshOperationHistory({ threadId: () => "other", state: () => ({ isRunning: false, messages: [] }), replace }, "thread", load);
    expect(load).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(["thread", "running", "messages"] as const)("does not overwrite a %s change while history loads", async (change) => {
    let threadId = "thread";
    let isRunning = false;
    let messages: unknown[] = [];
    let finish!: (value: typeof history) => void;
    const loaded = new Promise<typeof history>((resolve) => {
      finish = resolve;
    });
    const replace = vi.fn();
    const pending = refreshOperationHistory(
      { threadId: () => threadId, state: () => ({ isRunning, messages }), replace },
      "thread",
      () => loaded,
    );
    if (change === "thread") threadId = "other";
    if (change === "running") isRunning = true;
    if (change === "messages") messages = [{}];
    finish(history);
    await pending;
    expect(replace).not.toHaveBeenCalled();
  });
});

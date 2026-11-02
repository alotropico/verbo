import { describe, expect, it, vi, type Mock } from "vitest";
import { subscribeQueuePromotions, type PromotedMessage } from "./queue-promotion";

type Started = Parameters<Parameters<typeof subscribeQueuePromotions>[0]["onStarted"]>[0];
function fixture(): {
  append: Mock<(message: PromotedMessage) => void>;
  onError: (message: PromotedMessage) => void;
  stop: () => void;
  stopState: () => void;
  stopStarted: () => void;
  started: Started;
  update: (running: boolean) => void;
  end: () => Promise<void>;
} {
  let busy = true;
  let stateChanged: () => void = () => undefined;
  let runStart: () => void = () => undefined;
  let runEnd: () => void = () => undefined;
  let started: Started = () => undefined;
  const append = vi.fn<(message: PromotedMessage) => void>(() => {
    busy = true;
    runStart();
    stateChanged();
  });
  const onError = vi.fn();
  const stopState = vi.fn();
  const stopStarted = vi.fn();
  const stop = subscribeQueuePromotions({
    threadId: "thread",
    getState: () => ({ isRunning: busy, isLoading: false }),
    onRunStart: (listener) => {
      runStart = listener;
      return () => undefined;
    },
    onRunEnd: (listener) => {
      runEnd = listener;
      return () => undefined;
    },
    subscribe: (listener) => {
      stateChanged = listener;
      return stopState;
    },
    onStarted: (listener) => {
      started = listener;
      return stopStarted;
    },
    append,
    onError,
  });
  return {
    append,
    onError,
    stop,
    stopState,
    stopStarted,
    started: (payload: Parameters<typeof started>[0]) => started(payload),
    end: async () => {
      runEnd();
      await Promise.resolve();
    },
    update: (running: boolean) => {
      busy = running;
      stateChanged();
    },
  };
}

describe("queued message promotion", () => {
  it("waits for the idle snapshot after response completion and preserves every follow-up in order", async () => {
    const f = fixture();
    const first = { threadId: "thread", queueItemId: "one", text: "First follow-up", attachmentRefs: [] };
    const second = { threadId: "thread", queueItemId: "two", text: "Second follow-up", attachmentRefs: [] };
    f.started(first);
    f.started(second);
    f.update(true); // The run-end event can precede the client becoming idle.
    expect(f.append).not.toHaveBeenCalled();
    await f.end(); // Still running in the client snapshot: retain both messages.
    expect(f.append).not.toHaveBeenCalled();
    f.update(false);
    expect(f.append.mock.calls.map(([message]) => message.text)).toEqual([first.text]);
    f.update(false); // Idle may be observable before the queued run has settled.
    expect(f.append).toHaveBeenCalledTimes(1);
    await f.end();
    expect(f.append.mock.calls.map(([message]) => message.text)).toEqual([first.text, second.text]);
    f.update(false);
    expect(f.append).toHaveBeenCalledTimes(2);
  });

  it("ignores delivery events and duplicates while retaining attachment references", async () => {
    const f = fixture();
    const attachment = { id: "file", name: "note.md", mediaType: "text/markdown" };
    const payload = { threadId: "thread", queueItemId: "one", text: "Read this", attachmentRefs: [attachment] };
    f.started({ ...payload, threadId: "other" });
    f.started({ ...payload, event: { type: "delta" } });
    f.started(payload);
    f.started(payload);
    f.update(false);
    await f.end();
    expect(f.append).toHaveBeenCalledExactlyOnceWith({ queueItemId: "one", text: "Read this", attachmentRefs: [attachment] });
    f.started(payload);
    f.update(false);
    expect(f.append).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes when leaving the thread and reports an append failure", async () => {
    const f = fixture();
    f.append.mockImplementationOnce(() => {
      throw new Error("append failed");
    });
    f.started({ threadId: "thread", queueItemId: "one", text: "Pending" });
    f.update(false);
    await f.end();
    expect(f.onError).toHaveBeenCalledExactlyOnceWith({ queueItemId: "one", text: "Pending", attachmentRefs: [] });
    f.stop();
    expect(f.stopState).toHaveBeenCalledOnce();
    expect(f.stopStarted).toHaveBeenCalledOnce();
    f.started({ threadId: "thread", queueItemId: "two", text: "Wrong thread now" });
    f.update(false);
    expect(f.append).toHaveBeenCalledTimes(1);
  });
});

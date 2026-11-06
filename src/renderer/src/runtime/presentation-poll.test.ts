import { afterEach, expect, it, vi } from "vitest";
import { startPresentationPoll } from "./presentation-poll";

afterEach(() => vi.useRealTimers());

it("waits for a slow request before scheduling the next, and suppresses late unmount results", async () => {
  vi.useFakeTimers();
  let release!: (value: number) => void;
  const read = vi.fn(() => new Promise<number>((resolve) => { release = resolve; }));
  const publish = vi.fn();
  const stop = startPresentationPoll({ read, publish, visible: () => true, visibilityEvents: new EventTarget(), intervalMs: 15_000 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  release(1);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(publish).toHaveBeenCalledExactlyOnceWith(1);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  release(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
});

it("pauses while hidden and replaces a stale in-flight result when visible again", async () => {
  vi.useFakeTimers();
  let visible = false;
  const events = new EventTarget();
  let release!: (value: string) => void;
  const read = vi.fn<() => Promise<string>>()
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
    .mockResolvedValue("fresh");
  const publish = vi.fn();
  const stop = startPresentationPoll({ read, publish, visible: () => visible, visibilityEvents: events, intervalMs: 1000 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).not.toHaveBeenCalled();
  visible = true; events.dispatchEvent(new Event("visibilitychange"));
  visible = false; events.dispatchEvent(new Event("visibilitychange"));
  visible = true; events.dispatchEvent(new Event("visibilitychange"));
  expect(read).toHaveBeenCalledTimes(1);
  release("stale");
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledExactlyOnceWith("fresh");
  visible = false; events.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
});

it("recovers from rejected requests without an overlapping retry", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("ready");
  const publish = vi.fn(), onError = vi.fn();
  const stop = startPresentationPoll({ read, publish, onError, visible: () => true, visibilityEvents: new EventTarget(), intervalMs: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(onError).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenCalledExactlyOnceWith("ready");
  stop();
});

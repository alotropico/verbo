import { afterEach, describe, expect, it, vi } from "vitest";
import { startContextMeterRefresh } from "./context-meter-refresh";

afterEach(() => vi.useRealTimers());

describe("context meter refresh lifecycle", () => {
  it("never overlaps a slow read and waits a minute after completion", async () => {
    vi.useFakeTimers();
    let release!: (value: number) => void;
    const read = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    );
    const publish = vi.fn();
    const stop = startContextMeterRefresh({
      read,
      publish,
      visible: () => true,
      events: new EventTarget(),
      visibilityEvents: new EventTarget(),
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    release(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledWith(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    release(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("coalesces changes during a read and never publishes its stale result", async () => {
    vi.useFakeTimers();
    const events = new EventTarget();
    let release!: (value: string) => void;
    const read = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue("fresh");
    const publish = vi.fn();
    const stop = startContextMeterRefresh({ read, publish, visible: () => true, events, visibilityEvents: new EventTarget() });
    events.dispatchEvent(new Event("verbo:memory-changed"));
    events.dispatchEvent(new Event("verbo:settings-changed"));
    expect(read).toHaveBeenCalledTimes(1);
    release("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls).toEqual([["fresh"]]);
    stop();
    events.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("pauses while hidden, ignores hidden completions and refreshes on return", async () => {
    vi.useFakeTimers();
    const events = new EventTarget(),
      visibilityEvents = new EventTarget();
    let visible = false;
    let release!: (value: number) => void;
    const read = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    );
    const publish = vi.fn();
    const stop = startContextMeterRefresh({ read, publish, visible: () => visible, events, visibilityEvents });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).not.toHaveBeenCalled();
    visible = true;
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    expect(read).toHaveBeenCalledTimes(1);
    visible = false;
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    release(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(publish).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    visible = true;
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    expect(read).toHaveBeenCalledTimes(2);
    release(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledWith(2);
    stop();
  });

  it("retries a failed preview and preserves the existing display", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("initial")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue("recovered");
    const publish = vi.fn();
    const stop = startContextMeterRefresh({
      read,
      publish,
      visible: () => true,
      events: new EventTarget(),
      visibilityEvents: new EventTarget(),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(publish.mock.calls).toEqual([["initial"]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(publish.mock.calls).toEqual([["initial"], ["recovered"]]);
    stop();
  });

  it("does one fallback read per minute while app changes refresh immediately", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => "fresh");
    const events = new EventTarget();
    const stop = startContextMeterRefresh({ read, publish: () => undefined, visible: () => true, events, visibilityEvents: new EventTarget() });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(read).toHaveBeenCalledTimes(4);
    for (const event of ["verbo:memory-changed", "verbo:settings-changed", "focus"]) {
      events.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(read).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(read).toHaveBeenCalledTimes(7);
    stop();
  });
});

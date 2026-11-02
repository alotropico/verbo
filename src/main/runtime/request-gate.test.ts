import { expect, it, vi } from "vitest";
import { createRequestGate } from "./request-gate";

it("preserves non-preemption, priority, equal-priority order and queued cancellation", async () => {
  const gate = createRequestGate();
  const order: string[] = [];
  let release!: () => void;
  const active = gate.schedule(1, async () => {
    order.push("active");
    await new Promise<void>((done) => {
      release = done;
    });
  });
  const background = gate.schedule(2, async () => {
    order.push("background");
  });
  const first = gate.schedule(0, async () => {
    order.push("first");
  });
  const second = gate.schedule(0, async () => {
    order.push("second");
  });
  const abort = new AbortController();
  const cancelledWork = vi.fn(async () => {
    order.push("cancelled");
  });
  const cancelled = gate.schedule(-1, cancelledWork, abort.signal);
  const rejection = expect(cancelled).rejects.toThrow("fixture cancellation");
  abort.abort(new Error("fixture cancellation"));
  await new Promise((done) => setTimeout(done, 0));
  expect(order).toEqual(["active"]);
  release();
  await Promise.all([active, background, first, second, rejection]);
  expect(order).toEqual(["active", "first", "second", "background"]);
  expect(cancelledWork).not.toHaveBeenCalled();
});

it("rejects already cancelled jobs and continues after a task fails", async () => {
  const gate = createRequestGate();
  const abort = new AbortController();
  abort.abort(new Error("already cancelled"));
  const task = vi.fn(async () => "unused");
  await expect(gate.schedule(0, task, abort.signal)).rejects.toThrow("already cancelled");
  await expect(
    gate.schedule(0, async () => {
      throw new Error("failed");
    }),
  ).rejects.toThrow("failed");
  await expect(gate.schedule(0, async () => "next")).resolves.toBe("next");
  expect(task).not.toHaveBeenCalled();
});

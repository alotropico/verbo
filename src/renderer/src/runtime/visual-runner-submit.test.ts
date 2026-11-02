import { describe, expect, it, vi } from "vitest";
import type { VisualRun } from "@shared/visual-runner";
import { submitVisualRun } from "./visual-runner-submit";
const run: VisualRun = {
  id: "run",
  scenarioId: "env-platform",
  threadId: "owned",
  prompt: "predefined",
  state: "ready",
  phase: "ready",
  startedAt: 0,
  receiptIds: [],
  modelCalls: 0,
  toolEvents: 0,
};
function runtime(): ReturnType<Parameters<typeof submitVisualRun>[1]> {
  return {
    switchThread: vi.fn(async () => {}),
    state: () => ({ remoteId: "owned", loading: false, running: false, messages: 0 }),
    setText: vi.fn(),
    send: vi.fn(),
  };
}
describe("normal composer runner submission", () => {
  it("switches to the persisted thread then uses its ordinary composer", async () => {
    const r = runtime();
    await submitVisualRun(run, () => r, async () => true);
    expect(r.switchThread).toHaveBeenCalledWith("owned");
    expect(r.setText).toHaveBeenCalledWith("predefined");
    expect(r.send).toHaveBeenCalledTimes(1);
  });
  it("uses the replacement client after switching instead of submitting through the old scope", async () => {
    const previous = runtime();
    const selected = runtime();
    let current = previous;
    previous.state = () => ({ loading: false, running: false, messages: 0 });
    previous.switchThread = vi.fn(async () => { current = selected; });
    await submitVisualRun(run, () => current, async () => true);
    expect(previous.setText).not.toHaveBeenCalled();
    expect(previous.send).not.toHaveBeenCalled();
    expect(selected.setText).toHaveBeenCalledWith("predefined");
    expect(selected.send).toHaveBeenCalledTimes(1);
  });
  it("does not submit after stop or into nonempty history", async () => {
    const r = runtime();
    await expect(submitVisualRun(run, () => r, async () => false)).rejects.toThrow();
    r.state = () => ({ remoteId: "owned", loading: false, running: false, messages: 2 });
    await expect(submitVisualRun(run, () => r, async () => true)).rejects.toThrow();
    expect(r.send).not.toHaveBeenCalled();
  });
  it("rechecks the selected conversation after the asynchronous readiness check", async () => {
    const r = runtime();
    await expect(submitVisualRun(run, () => r, async () => {
      r.state = () => ({ remoteId: "another", loading: false, running: false, messages: 0 });
      return true;
    })).rejects.toThrow(/not ready/u);
    expect(r.setText).not.toHaveBeenCalled();
    expect(r.send).not.toHaveBeenCalled();
  });
});

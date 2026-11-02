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
function runtime(): Parameters<typeof submitVisualRun>[1] {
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
    await submitVisualRun(run, r, async () => true);
    expect(r.switchThread).toHaveBeenCalledWith("owned");
    expect(r.setText).toHaveBeenCalledWith("predefined");
    expect(r.send).toHaveBeenCalledTimes(1);
  });
  it("does not submit after stop or into nonempty history", async () => {
    const r = runtime();
    await expect(submitVisualRun(run, r, async () => false)).rejects.toThrow();
    r.state = () => ({ remoteId: "owned", loading: false, running: false, messages: 2 });
    await expect(submitVisualRun(run, r, async () => true)).rejects.toThrow();
    expect(r.send).not.toHaveBeenCalled();
  });
});

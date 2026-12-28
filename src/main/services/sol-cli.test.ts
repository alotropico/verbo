import { describe, expect, it, vi } from "vitest";
import { CODING_MODEL } from "../../shared/models";
import { withModelExchanges } from "../runtime/model-exchange";
import { generateCode, solArgs, solResult } from "./sol-cli";

describe("Sol coding provider", () => {
  it("pins Sol to high on current and older CLI installations", () => {
    for (const legacy of [false, true]) {
      const args = solArgs(legacy);
      expect(args[args.indexOf("--model") + 1]).toBe(CODING_MODEL.id);
      expect(args).toContain(legacy ? 'model_reasoning_effort="high"' : "high");
      expect(args).toContain("read-only");
      expect(args).toContain("--ignore-user-config");
      expect(args).toContain("--ephemeral");
      expect(args.at(-1)).toBe("-");
    }
  });
  it("captures the actual coding family and effort alongside the request", async () => {
    const saved = vi.fn();
    await withModelExchanges(saved, () => generateCode("Write code", new AbortController().signal, 1000,
      async () => ({ text: "Done", prompt: 2, generated: 1 })));
    expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({
      remoteFamily: CODING_MODEL.family,
      tokenUsage: expect.objectContaining({ input: 2, output: 1, estimatedTotal: false }),
      request: expect.objectContaining({ model: CODING_MODEL.id, effort: CODING_MODEL.effort }),
    }));
  });
  it("only accepts completed text and ignores reasoning", () => {
    const answer = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fn main() {}" } });
    const done = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 4 } });
    const item = (type: string) => JSON.stringify({ type: "item.started", item: { type } });
    expect(solResult([item("reasoning"), answer, done].join("\n"))).toEqual({ text: "fn main() {}", prompt: 9, generated: 4 });
    expect(() => solResult(answer)).toThrow();
    expect(() => solResult([item("command_execution"), answer, done].join("\n"))).toThrow();
    expect(() => solResult(done)).toThrow();
  });
  it("sanitizes provider errors and does not switch providers or increase effort", async () => {
    const generate = vi.fn(async () => { throw Error("sensitive account error"); });
    await expect(generateCode("Show a Go example", new AbortController().signal, 1000, generate)).rejects.toThrow("sol_failed");
    expect(generate).toHaveBeenCalledOnce();
  });
});

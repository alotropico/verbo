import { describe, expect, it } from "vitest";
import {
  projectRoleMemory,
  projectResponderHistory,
  MAX_ROLE_MEMORY_TOKENS,
  MAX_RESPONDER_HISTORY_RECORDS,
  MAX_RESPONDER_HISTORY_TOKENS,
} from "./memory-projector";
import type { ContextSource } from "../cts";
import type { ContextMessage } from "../../runtime/context-builder";

describe("role memory projection", () => {
  it("bounds combined notes to MAX_ROLE_MEMORY_TOKENS (512 tokens) and reports omitted count", () => {
    // Each note has ~100 characters (~25 tokens)
    const notes: string[] = [];
    for (let i = 0; i < 40; i++) {
      notes.push(`Note ${i}: ` + "factual detail ".repeat(5));
    }

    const sources: ContextSource[] = [
      {
        id: "notes.commander",
        audience: ["commander"],
        kind: "data",
        text: notes.join("\n"),
      },
    ];

    const proj = projectRoleMemory(sources, MAX_ROLE_MEMORY_TOKENS);
    expect(proj.totalTokens).toBeLessThanOrEqual(MAX_ROLE_MEMORY_TOKENS);
    expect(proj.notes.length).toBeGreaterThan(0);
    expect(proj.omittedCount).toBeGreaterThan(0);
    expect(proj.notes.length + proj.omittedCount).toBe(40);
  });

  it("ignores sources with kind === 'instructions'", () => {
    const sources: ContextSource[] = [
      {
        id: "guidance",
        audience: ["commander"],
        kind: "instructions",
        text: "Must be in system instructions, not memory notes",
      },
    ];
    const proj = projectRoleMemory(sources);
    expect(proj.notes).toEqual([]);
    expect(proj.omittedCount).toBe(0);
  });

  it("deduplicates notes deterministically", () => {
    const sources: ContextSource[] = [
      {
        id: "notes.commander",
        audience: ["commander"],
        kind: "data",
        text: "Fact A\nFact B\nFact A",
      },
    ];
    const proj = projectRoleMemory(sources);
    expect(proj.notes).toEqual(["Fact A", "Fact B"]);
    expect(proj.omittedCount).toBe(0);
  });
});

describe("responder history projection", () => {
  it("bounds history to MAX_RESPONDER_HISTORY_RECORDS (4) and MAX_RESPONDER_HISTORY_TOKENS (1024)", () => {
    const history: ContextMessage[] = [
      { role: "user", content: "msg 1" },
      { role: "assistant", content: "msg 2" },
      { role: "user", content: "msg 3" },
      { role: "assistant", content: "msg 4" },
      { role: "user", content: "msg 5" },
      { role: "assistant", content: "msg 6" },
      { role: "user", content: "msg 7" },
    ];

    const proj = projectResponderHistory(history, MAX_RESPONDER_HISTORY_RECORDS, MAX_RESPONDER_HISTORY_TOKENS);
    expect(proj.history).toHaveLength(4);
    expect(proj.omittedCount).toBe(3);
    expect(proj.history.map((m) => m.content)).toEqual(["msg 4", "msg 5", "msg 6", "msg 7"]);
  });

  it("bounds by tokens if records are large", () => {
    const history: ContextMessage[] = [
      { role: "user", content: "x".repeat(3000) }, // ~750 tokens
      { role: "assistant", content: "y".repeat(3000) }, // ~750 tokens -> together ~1500 tokens > 1024
    ];

    const proj = projectResponderHistory(history, 4, 1024);
    expect(proj.history).toHaveLength(1);
    expect(proj.omittedCount).toBe(1);
  });
});

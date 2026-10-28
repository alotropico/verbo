import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compactToolResult, fitToolMessages, contextTokens, type ContextMessage } from "./context-builder";
import { createRegistry, type Capability } from "../test-support/registry";
import { dispatchModelTool } from "../capabilities/registry";
import { createInvocationPolicy } from "../agents/policy";

describe("discovery compaction and retained knowledge execution", () => {
  it("preserves up to 3 search candidates with syntax, example, and reports omissions", () => {
    const searchPayload = {
      action: "capabilities.search",
      status: "success",
      summary: "Found 5 candidates.",
      data: {
        matches: [
          { id: "projects.list", kind: "command", syntax: "projects.list {}", example: { cursor: "cur-1" }, description: "List projects" },
          { id: "projects.inspect", kind: "command", syntax: "projects.inspect {id}", example: { id: "p1" }, description: "Inspect project" },
          { id: "projects.files", kind: "command", syntax: "projects.files {id}", example: { id: "p1" }, description: "List project files" },
          { id: "projects.resolve", kind: "command", syntax: "projects.resolve {path}", example: { path: "src" }, description: "Resolve path" },
          { id: "projects.open", kind: "command", syntax: "projects.open {id}", example: { id: "p1" }, description: "Open project" },
        ],
      },
    };

    const compactedStr = compactToolResult(JSON.stringify(searchPayload));
    const compacted = JSON.parse(compactedStr);

    expect(compacted.data.matches).toHaveLength(3);
    expect(compacted.data.matchesOmitted).toBe(2);
    expect(compacted.data.matches[0]).toEqual({
      id: "projects.list",
      kind: "command",
      syntax: "projects.list {}",
      example: { cursor: "cur-1" },
      description: "List projects",
    });
    expect(compacted.data.matches[1].id).toBe("projects.inspect");
    expect(compacted.data.matches[2].id).toBe("projects.files");
  });

  it("preserves describe entries with approval, kind, syntax, valid example", () => {
    const describePayload = {
      action: "capabilities.describe",
      status: "success",
      summary: "Described 2 commands.",
      data: {
        entries: [
          {
            id: "files.read",
            kind: "command",
            approval: "none",
            syntax: 'files.read {"path":"work:/doc.txt"}',
            example: { path: "work:/doc.txt" },
            description: "Read a UTF-8 text file inside a scope.",
          },
          {
            id: "files.stat",
            kind: "command",
            approval: "none",
            syntax: 'files.stat {"path":"work:/doc.txt"}',
            example: { path: "work:/doc.txt" },
            description: "Get file metadata.",
          },
        ],
      },
    };

    const compactedStr = compactToolResult(JSON.stringify(describePayload));
    const compacted = JSON.parse(compactedStr);

    expect(compacted.data.entries).toHaveLength(2);
    expect(compacted.data.entries[0]).toEqual({
      id: "files.read",
      kind: "command",
      approval: "none",
      syntax: 'files.read {"path":"work:/doc.txt"}',
      example: { path: "work:/doc.txt" },
      description: "Read a UTF-8 text file inside a scope.",
    });
  });

  it("handles oversized examples by retaining id and marking rediscoverable without emitting invalid JSON", () => {
    const oversizedPayload = {
      action: "capabilities.describe",
      status: "success",
      summary: "Described oversized command.",
      data: {
        entries: [
          {
            id: "custom.giant",
            kind: "command",
            syntax: "custom.giant {data}",
            example: { payload: "x".repeat(3000) }, // very large example
            description: "Giant command",
          },
        ],
      },
    };

    const compactedStr = compactToolResult(JSON.stringify(oversizedPayload));
    const compacted = JSON.parse(compactedStr);

    expect(compacted.data.entries[0].id).toBe("custom.giant");
    expect(compacted.data.entries[0].rediscoverable).toBe(true);
    expect(compacted.data.entries[0].example).toBeUndefined();
    // Valid JSON parseable
    expect(() => JSON.parse(compactedStr)).not.toThrow();
  });

  it("forces actual tool-history pressure, compacts, and successfully invokes using ONLY retained knowledge", async () => {
    let executedArgs: unknown = null;
    const capability: Capability = {
      id: "projects.list",
      description: "List registered projects",
      kind: "read",
      approval: "none",
      example: { cursor: "page-1" },
      args: z.object({ cursor: z.string().optional() }).strict(),
      execute: (args) => {
        executedArgs = args;
        return {
          action: "projects.list",
          status: "success",
          summary: "Listed projects successfully.",
          data: { items: [{ id: "p1", name: "Verbo" }] },
        };
      },
    };

    const registry = createRegistry([capability]);
    const policy = createInvocationPolicy({
      id: "test-inv",
      agentId: "commander",
      allowed: { modules: ["projects"], actions: [] },
      discoverable: { modules: ["projects"], actions: [] },
      exposed: true,
      forbidden: [],
    });

    // 1. Dispatch capabilities.search
    const searchRes = await dispatchModelTool(
      registry,
      "capabilities.search",
      { query: "projects" },
      { actor: "model", threadId: "t1", invocation: policy },
    );
    expect(searchRes.status).toBe("success");

    // 2. Put search result in messages and force compaction via tool-history pressure
    const toolMsg: ContextMessage = {
      role: "tool",
      toolName: "capabilities.search",
      content: JSON.stringify(searchRes),
    };
    const messages: ContextMessage[] = [
      { role: "system", content: "Instructions" },
      { role: "user", content: "List projects" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "capabilities.search", arguments: { query: "projects" } }],
      },
      toolMsg,
    ];

    // Force compaction by setting a tight budget that requires compacting tool messages
    const tightBudget = contextTokens(messages) - 20;
    fitToolMessages(messages, tightBudget);

    // 3. Extract retained knowledge from the compacted tool message
    const compactedData = JSON.parse(toolMsg.content) as {
      data?: {
        matches?: Array<{ id: string; example?: Record<string, unknown>; syntax?: string }>;
      };
      detail?: string;
    };
    const matches = compactedData.detail
      ? (JSON.parse(compactedData.detail) as { matches?: Array<{ id: string; example?: Record<string, unknown>; syntax?: string }> }).matches
      : compactedData.data?.matches;
    expect(matches).toBeDefined();
    const candidate = matches![0];
    expect(candidate.id).toBe("projects.list");
    expect(candidate.example).toBeDefined();

    // 4. Issue actions.invoke using ONLY the retained candidate ID and example
    const invokeRes = await dispatchModelTool(
      registry,
      "actions.invoke",
      {
        name: candidate.id,
        args: candidate.example ?? {},
      },
      { actor: "model", threadId: "t1", invocation: policy },
    );

    // 5. Verify the invocation succeeded with status success using the retained contract
    expect(invokeRes.status).toBe("success");
    expect(invokeRes.summary).toBe("Listed projects successfully.");
    expect(executedArgs).toEqual({ cursor: "page-1" });
  });
});

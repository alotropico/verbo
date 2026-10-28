import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ChatEvent } from "../../shared/chat-ipc";
import { createCaseEnv, COVERAGE_THREAD, type CaseEnv } from "../capabilities/coverage-cases";
import { expandHistoryWithTurnEvents, loadTurnEvents } from "../db/turn-events";
import { decideOperation } from "../files/mutation-plan";
import { resolveApproval } from "./approval-wait";
import { createTurnController } from "./controller";
import { createTurnDispatcher } from "./turn-dispatcher";

const state = vi.hoisted(() => ({
  database: undefined as unknown as DatabaseSync,
  dispatcher: undefined as unknown as ReturnType<typeof createTurnDispatcher>,
}));
vi.mock("electron", () => ({ app: { getPath: () => ".", getAppPath: () => "." } }));
vi.mock("../db/database", () => ({ getDatabase: () => state.database }));
vi.mock("./queue-service", () => ({ turnDispatcher: () => state.dispatcher }));
import { runControllerWork } from "./controller-service";

let environment: CaseEnv | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await environment?.dispose();
  environment = undefined;
});

describe("local command durable observations", () => {
  it("journals a slash-command approval before waiting and replaces it with one settled history result", async () => {
    const inference = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Local commands must not invoke a model"));
    const env = (environment = createCaseEnv("local-command-recovery"));
    env.registerScope();
    writeFileSync(join(env.scopeDir, "draft.md"), "draft text");
    state.database = env.database;
    state.dispatcher = createTurnDispatcher(env.database);
    const controller = createTurnController({ database: env.database, dispatcher: state.dispatcher, work: runControllerWork });
    const events: ChatEvent[] = [];
    const run = controller.admitTurn(
      {
        turnId: "local-command",
        threadId: COVERAGE_THREAD,
        userMessageId: "local-user",
        assistantMessageId: "local-reply",
        source: "typed",
        admission: "immediate",
        attachmentIds: [],
        text: '/files.edit {"path":"scope:/draft.md","mode":"replace","find":"draft","replace":"final","expectedMatches":1}',
      },
      (event) => events.push(event),
    );
    await vi.waitFor(() => expect(events.some((event) => event.type === "approval")).toBe(true), { timeout: 20_000 });
    const approval = events.find((event) => event.type === "approval");
    if (approval?.type !== "approval") throw new Error("Missing approval");
    try {
      const journal = loadTurnEvents(env.database, "local-reply");
      expect(journal.some((event) => event.kind === "assistant_tools")).toBe(true);
      const observed = journal.filter((event) => event.kind === "tool_result");
      expect(observed).toHaveLength(1);
      expect(JSON.stringify(observed)).toContain("requires_confirmation");
      expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
    } finally {
      const denied = await decideOperation({
        database: env.database,
        operationId: approval.result.operationId!,
        threadId: COVERAGE_THREAD,
        decision: "deny",
      });
      resolveApproval(approval.result.operationId!, denied);
      await run.completion;
    }
    const context = expandHistoryWithTurnEvents(env.database, [{ id: "local-reply", role: "assistant", content: "" }]);
    expect(context.filter((message) => message.role === "assistant" && message.toolCalls?.length)).toHaveLength(1);
    expect(context.filter((message) => message.role === "tool")).toHaveLength(1);
    expect(JSON.stringify(context)).not.toContain('"status":"requires_confirmation"');
    expect(readFileSync(join(env.scopeDir, "draft.md"), "utf8")).toBe("draft text");
    expect(inference).not.toHaveBeenCalled();
  }, 60_000);
});

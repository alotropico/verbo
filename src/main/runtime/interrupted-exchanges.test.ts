import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { closeInterruptedExchanges } from "./interrupted-turns";
import { beginModelExchange, readModelExchanges, saveModelExchange, withModelExchanges } from "./model-exchange";

describe("interrupted model exchanges (§10.2)", () => {
  it("closes exchanges a restart left running, and only for the recovered turn", () => {
    const database = new DatabaseSync(":memory:");
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('chat','Fixture',1,1)").run();
    for (const id of ["reply", "other"])
      database
        .prepare("INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES(?,'chat','assistant','{}','complete',1)")
        .run(id);
    for (const [messageId, turnId] of [
      ["reply", "turn"],
      ["other", "turn-2"],
    ] as const)
      withModelExchanges(
        (value) => saveModelExchange(database, { threadId: "chat", assistantMessageId: messageId, turnId }, value),
        () => {
          // Saved at begin, never finished: the process died mid-call.
          beginModelExchange(JSON.stringify({ model: "m", messages: [] }));
        },
      );
    expect(closeInterruptedExchanges(database, "turn")).toBe(1);
    expect(readModelExchanges(database, { threadId: "chat", messageId: "reply" }).requests[0]?.status).toBe("incomplete");
    expect(readModelExchanges(database, { threadId: "chat", messageId: "other" }).requests[0]?.status).toBe("running");
    database.close();
  });
});

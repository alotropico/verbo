import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "./migrate";
import { LEGACY_MODEL_LABELS } from "../../shared/models";
import { readChatMetadata, saveTokenUsage } from "./token-usage";
import { beginModelExchange, purgeTurnDiagnostics, saveModelExchange, withModelExchanges } from "../runtime/model-exchange";
import { tokenUsage } from "../runtime/token-usage";

let db: DatabaseSync;
const identity = { threadId: "chat", assistantMessageId: "reply", turnId: "turn" };
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateDatabase(db, VERBO_MIGRATIONS.slice(0, -1));
  db.exec(`
    INSERT INTO threads(id,title,created_at,updated_at) VALUES ('chat','First',1,1),('other','Second',2,2);
    INSERT INTO messages(id,thread_id,role,content_json,created_at)
      VALUES ('reply','chat','assistant','{}',2), ('second','chat','assistant','{}',3);
  `);
  migrateDatabase(db, VERBO_MIGRATIONS);
});
afterEach(() => db.close());

it("counts every model call once and keeps totals after diagnostics expire, until the chat is deleted", () => {
  withModelExchanges(
    (record) => {
      saveModelExchange(db, identity, record);
      if (record.status === "completed") saveModelExchange(db, identity, record);
    },
    () => {
      const body = JSON.stringify({ model: "my-local", messages: ["sensitive prompt"] });
      const local = beginModelExchange(body)!;
      local.chunk({ message: { content: "hello" } });
      local.chunk({ done: true, prompt_eval_count: 100, eval_count: 10 });
      local.finish();
      const retry = beginModelExchange(body)!;
      retry.chunk({ done: true, prompt_eval_count: 5, eval_count: 2 });
      retry.finish();
      const remote = beginModelExchange('{"model":"advanced"}', { remoteFamily: "Future" })!;
      remote.remoteUsage("private", { text: "also private", prompt: 20, generated: 8 });
      remote.finish(Error("contract rejected"));
    },
  );
  saveTokenUsage(db, { id: "title", threadId: "chat", model: "my-local", usage: tokenUsage({ prompt: 3, generated: 4 }, 0, 0) });
  const result = readChatMetadata(db, "chat");
  expect(result).toMatchObject({
    title: "First",
    messages: 2,
    replies: 2,
    trackedReplies: 1,
    models: [
      { model: "my-local", input: 108, output: 16, calls: 3, titleCalls: 1, estimatedTotal: false },
      { model: "advanced", remoteFamily: "Future", calls: 1, input: 20, output: 8, estimatedTotal: false },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/private|sensitive/);
  expect(readChatMetadata(db, "other").models).toEqual([]);
  expect(purgeTurnDiagnostics(db).deletedRows).toBeGreaterThan(0);
  db.exec("UPDATE threads SET status='archived' WHERE id='chat'");
  expect(readChatMetadata(db, "chat")).toEqual(result);
  db.exec("DELETE FROM threads WHERE id='chat'");
  expect(db.prepare("SELECT count(*) AS n FROM thread_token_usage").get()?.n).toBe(0);
});

it("estimates output across chunks, reasoning and tool calls, including interrupted streams", () => {
  withModelExchanges(
    (record) => saveModelExchange(db, identity, record),
    () => {
      const capture = beginModelExchange('{"model":"testing","messages":["hi"]}')!;
      capture.chunk({ message: { thinking: "abcd" } });
      capture.chunk({ message: { content: "e" } });
      capture.chunk({ message: { content: "fgh", tool_calls: [{}] } });
      capture.finish(Error("cancelled"), true);
      const failed = beginModelExchange('{"model":"offline"}')!;
      failed.finish(Error("not connected"));
    },
  );
  expect(readChatMetadata(db, "chat").models).toMatchObject([
    { model: "testing", calls: 1, output: 3, estimatedInput: true, estimatedOutput: true, estimatedTotal: true },
  ]);
});

it("preserves actual zeroes, partial counts and provider totals when the split needs estimation", () => {
  expect(tokenUsage({ prompt: 0, generated: 0 }, 10, 32)).toMatchObject({ input: 0, output: 0, estimatedTotal: false });
  expect(tokenUsage({ prompt: 5, generated: -1 }, 10, 32)).toMatchObject({
    input: 5,
    output: 8,
    estimatedInput: false,
    estimatedOutput: true,
  });
  expect(tokenUsage({ total: 200 }, 15, 20)).toEqual({
    input: 150,
    output: 50,
    estimatedTotal: false,
    estimatedInput: true,
    estimatedOutput: true,
  });
});

it("identifies legacy remote calls and preserves saved family names", () => {
  const insert = db.prepare(
    "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'chat','reply','turn',0,'model_exchange',?,1)",
  );
  for (const details of [
    { request: { model: "prior-fallback", fallbackReason: "invalid_output" } },
    { request: { model: "gpt-6.2-sol" }, agent: { purpose: "coding" } },
    { request: { model: "custom", fallbackReason: "invalid_output" }, remoteFamily: "Captured" },
  ]) {
    insert.run(
      details.request.model,
      JSON.stringify({ ...details, status: "completed", metrics: { promptTokens: 11, generatedTokens: 8 } }),
    );
  }
  const models = readChatMetadata(db, "chat").models;
  expect(models.map((row) => row.remoteFamily)).toEqual(["Captured", LEGACY_MODEL_LABELS.solFamily, LEGACY_MODEL_LABELS.grokFamily]);
});

it("imports retained metrics once without requiring old diagnostics to stay available", () => {
  const insert = db.prepare(
    "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'chat','reply','turn',0,'model_exchange',?,1)",
  );
  insert.run(
    "model-exchange:old",
    JSON.stringify({
      status: "completed",
      effectiveSettings: { model: "old" },
      metrics: { promptTokens: 22, generatedTokens: 10 },
      capture: "omitted-limit",
    }),
  );
  insert.run("model-exchange:invalid", "invalid json");
  expect(readChatMetadata(db, "chat").models).toMatchObject([{ calls: 1, model: "old", input: 22, output: 10 }]);
  purgeTurnDiagnostics(db);
  expect(readChatMetadata(db, "chat").models).toHaveLength(1);
});

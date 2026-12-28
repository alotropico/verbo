import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { appendMessage, archiveThread, fetchThread, initializeThread, listThreads, sentHistory } from "./conversations";
import { recordTurnEvent } from "../db/turn-events";

let db: DatabaseSync;
vi.mock("../db/database", () => ({ getDatabase: () => db }));
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateDatabase(db, VERBO_MIGRATIONS);
  initializeThread("regular");
});
afterEach(() => db.close());

it("keeps the family across replies but clears older warnings and errors", () => {
  const user = appendMessage("regular", undefined, { role: "user", content: "hello" });
  const warn = appendMessage("regular", user, { role: "assistant", content: [
    { name: "execution-trace", data: { nodes: [{ severity: "warning" }] } },
  ] });
  expect(fetchThread("regular").replyStatus).toBe("warning");
  expect(fetchThread("regular").fallbackFamily).toBeUndefined();
  recordTurnEvent(db, { id: "event", threadId: "regular", messageId: warn, turnId: "turn",
    kind: "model_fallback", payload: { family: "Luna" }, seq: 1 });
  const failed = appendMessage("regular", warn, { role: "assistant", content: [
    { name: "backend-notice", data: { severity: "error" } },
  ] });
  expect(listThreads()[0]).toMatchObject({ replyStatus: "error", fallbackFamily: "Luna" });
  appendMessage("regular", failed, { role: "assistant", content: [{ type: "text", text: "ok" }] });
  expect(fetchThread("regular")).toMatchObject({ replyStatus: "success", fallbackFamily: "Luna" });
});

it.each([
  ["model_exchange", { agent: { purpose: "coding" }, effectiveSettings: { model: "gpt-6.2-sol" } }, "Sol"],
  ["model_exchange", { remoteFamily: "New family", effectiveSettings: { model: "another-version" } }, "New family"],
  ["model_exchange", { remoteFamily: "Recorded", agent: { purpose: "coding" }, effectiveSettings: { model: "gpt-6.2-sol" } }, "Recorded"],
  ["model_exchange", { agent: { purpose: "routing" }, effectiveSettings: { model: "local" } }, undefined],
  ["exchange_trace", { kind: "controller_decision", payload: { type: "grok_fallback" } }, "Grok"],
  ["exchange_trace", { kind: "controller_decision", payload: { type: "grok_fallback", family: "Recorded" } }, "Recorded"],
] as const)("resolves current and historical families from %s %#", (kind, payload, family) => {
  const assistant = appendMessage("regular", undefined, { role: "assistant", content: "ok" });
  db.prepare("INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run("event", "regular", assistant, "turn", 1, kind, JSON.stringify(payload), Date.now());
  expect(fetchThread("regular").fallbackFamily).toBe(family);
  expect(listThreads()[0]?.fallbackFamily).toBe(family);
});

it("keeps the latest remote family in the sidebar after detailed model records expire", () => {
  const first = appendMessage("regular", undefined, { role: "assistant", content: "first" });
  recordTurnEvent(db, { id: "first-event", threadId: "regular", messageId: first, turnId: "first-turn",
    kind: "model_fallback", payload: { family: "Earlier" }, seq: 1 });
  const next = appendMessage("regular", first, { role: "assistant", content: "second" });
  db.prepare("INSERT INTO thread_token_usage VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("call", "regular", next, "remote-model", "Latest", 10, 2, 0, 0, 0);
  expect(listThreads()[0]?.fallbackFamily).toBe("Latest");
  expect(fetchThread("regular").fallbackFamily).toBe("Latest");
});

it("recalls only sent text across regular chats in reverse order", () => {
  initializeThread("other");
  appendMessage("regular", undefined, { role: "user", content: "one" });
  const id = appendMessage("other", undefined, { role: "user", content: [
    { type: "text", text: "two\nlines" }, { type: "file", name: "private" },
  ] });
  appendMessage("other", id, { role: "assistant", content: "never recall" });
  expect(sentHistory()).toEqual(["two\nlines", "one"]);
  archiveThread("other");
  expect(sentHistory()).toEqual(["one"]);
});

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { readChatStats } from "./chat-stats";

vi.mock("../db/database", () => ({ getDatabase: () => db }));
let db: DatabaseSync;
const now = new Date(2026, 2, 11, 12).getTime();

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateDatabase(db, VERBO_MIGRATIONS);
  db.exec(
    "INSERT INTO threads(id,title,status,created_at,updated_at) VALUES ('one','private title','regular',0,0),('two','private title','archived',0,0)",
  );
});
afterEach(() => db.close());

function reply(id: string, trace: unknown, at = now, thread = "one", status = "complete"): void {
  const content = [
    { type: "text", text: "private answer" },
    { name: "execution-trace", data: trace },
  ];
  db.prepare("INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES(?,?,'assistant',?,?,?)").run(
    id,
    thread,
    JSON.stringify({ content }),
    status,
    at,
  );
}

it("uses local calendar days, includes archives, deduplicates fallback calls and excludes non-replies", async () => {
  const first = new Date(2026, 2, 5).getTime();
  reply("a", {}, first, "two");
  reply("b", {}, first - 1);
  reply("c", {});
  reply("future", {}, now + 1);
  db.exec("INSERT INTO messages(id,thread_id,role,content_json,created_at) VALUES ('user','one','user','{}'," + now + ")");
  for (const id of ["first", "second"]) {
    db.prepare(
      "INSERT INTO turn_events(id,thread_id,message_id,turn_id,seq,kind,payload_json,created_at) VALUES(?,'one','c','turn',1,'model_fallback','{}',?)",
    ).run(id, now);
  }
  const stats = await readChatStats(db, 7, now);
  expect(stats).toMatchObject({ replies: 2, chats: 2, fallbacks: 1, timing: { samples: 0, median: null, p95: null } });
  expect(stats.daily.map((day) => day.replies)).toEqual([1, 0, 0, 0, 0, 0, 1]);
  expect(JSON.stringify(stats)).not.toContain("private");
  expect((await readChatStats(db, 30, now)).replies).toBe(3);
});

it("separates stopped and failed replies, subtracts approval waits and uses a strict five-second goal", async () => {
  reply("fast", { timing: { workStartedAt: 100, resultReadyAt: 6099, approvalWaitMs: 1000 } });
  reply(
    "boundary",
    {
      summary: { workMs: 5000 },
      nodes: [
        { kind: "routing", durationMs: 122, disposition: "executed" },
        { kind: "call", durationMs: 1200, disposition: "executed", severity: "warning" },
        { kind: "call", durationMs: 70, disposition: "executed", child: true },
      ],
    },
    now,
    "two",
  );
  reply("cancel", { summary: { workMs: 800 }, nodes: [{ kind: "reply", outcome: "cancelled" }] });
  reply("failed", { summary: { workMs: 100 }, incidents: [{ severity: "error" }] });
  reply("invalid", { timing: { workStartedAt: 200, resultReadyAt: 100 } });
  const stats = await readChatStats(db, 7, now);
  expect(stats.outcomes).toEqual({ success: 2, warning: 1, error: 1, stopped: 1 });
  expect(stats.timing).toEqual({ samples: 2, median: 4999.5, p95: 5000, underGoal: 1 });
  expect(stats.distribution).toEqual([0, 1, 1, 0, 0]);
  expect(stats.stages.map((stage) => stage.timing.median)).toEqual([122, 1200]);
  expect(stats.slowest).toEqual([{ threadId: "two", ms: 5000, at: now }]);
});

it("summarizes more than one batch and returns only the five slowest qualifying replies", async () => {
  expect((await readChatStats(db, 7, now)).replies).toBe(0);
  for (let n = 1; n <= 100; n++) reply(String(n), { summary: { workMs: n * 1000 } });
  const stats = await readChatStats(db, 90, now);
  expect(stats.timing).toEqual({ samples: 100, median: 50500, p95: 95000, underGoal: 4 });
  expect(stats.distribution).toEqual([1, 3, 5, 20, 71]);
  expect(stats.slowest.map((item) => item.ms)).toEqual([100000, 99000, 98000, 97000, 96000]);
});

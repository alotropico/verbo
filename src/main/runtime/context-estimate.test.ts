import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createMemoryStore } from "../db/memory";
import { estimateContextMeters, historyForThread } from "./context-estimate";

describe("context meter preview", { timeout: 20_000 }, () => {
  it("counts only the active edit branch", () => {
    const database = new DatabaseSync(":memory:");
    migrateDatabase(database, VERBO_MIGRATIONS);
    try {
      database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('t','Fixture',1,1)").run();
      for (const [id, parent, text] of [
        ["u", null, "Question"],
        ["old", "u", "Abandoned answer"],
        ["new", "u", "Current answer"],
      ])
        database
          .prepare(
            "INSERT INTO messages(id,thread_id,parent_id,role,content_json,status,created_at) VALUES(?,'t',?,'assistant',?,'complete',1)",
          )
          .run(id!, parent ?? null, JSON.stringify({ content: text }));
      database.prepare("UPDATE threads SET head_id='new' WHERE id='t'").run();
      expect(historyForThread(database, "t").map((message) => message.id)).toEqual(["u", "new"]);
    } finally {
      database.close();
    }
  });
  it.skipIf(!["baseline", "candidate"].includes(process.env.VERBO_CONTEXT_TIMING ?? ""))(
    "measures empty and small chat preview responsiveness with global Alo",
    async () => {
      const { globalAlo } = await import("../alo/global-runtime.mjs");
      const runtime = globalAlo();
      vi.stubEnv("VERBO_ALO_NODE", runtime.node);
      vi.stubEnv("VERBO_ALO_ENTRY", runtime.entry);
      const database = new DatabaseSync(":memory:");
      migrateDatabase(database, VERBO_MIGRATIONS);
      const threadId = randomUUID();
      database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,1,1)").run(threadId, "Fixture");
      const results: unknown[] = [];
      try {
        for (const size of ["empty", "two-messages"]) {
          if (size === "two-messages") {
            for (const role of ["user", "assistant"])
              database
                .prepare("INSERT INTO messages(id,thread_id,role,content_json,status,created_at) VALUES(?,?,?,?,?,?)")
                .run(
                  randomUUID(),
                  threadId,
                  role,
                  JSON.stringify({ content: [{ type: "text", text: "A short fixture message." }] }),
                  "complete",
                  role === "user" ? 1 : 2,
                );
          }
          for (let sample = 0; sample < 3; sample++) {
            let ticks = 0;
            const timer = setInterval(() => ticks++, 5);
            const started = performance.now();
            const value = await estimateContextMeters({ database, threadId, numCtx: 16384 });
            const elapsedMs = performance.now() - started;
            clearInterval(timer);
            expect(value.memoryTokens).toBe(0);
            expect(value.contextTokens).toBeGreaterThan(0);
            results.push({ size, sample, elapsedMs, heartbeatTicks: ticks, value });
          }
        }
        console.log("CONTEXT_TIMING", JSON.stringify(results));
        const label = process.env.VERBO_CONTEXT_TIMING === "baseline" ? "baseline" : "candidate";
        writeFileSync(
          resolve(`.tmp/records/2026-10-30-chat-responsiveness/${label}-timing.json`),
          JSON.stringify({ at: new Date().toISOString(), node: process.versions.node, results }, null, 2),
        );
      } finally {
        database.close();
      }
    },
  );

  it("keeps role-specific memory, thread history and external edits fresh", async () => {
    const database = new DatabaseSync(":memory:");
    migrateDatabase(database, VERBO_MIGRATIONS);
    const store = createMemoryStore(database);
    try {
      let eventLoopProgressed = false;
      const heartbeat = setTimeout(() => {
        eventLoopProgressed = true;
      }, 0);
      const before = await estimateContextMeters({ database, numCtx: 8192, audience: "conversational" });
      clearTimeout(heartbeat);
      expect(eventLoopProgressed).toBe(true);
      expect(
        store.add({ actor: "ui", text: "Keep replies concise.", scope: "global", inclusion: "always", audiences: ["conversational"] }).ok,
      ).toBe(true);
      const after = await estimateContextMeters({ database, numCtx: 8192, audience: "conversational" });
      const other = await estimateContextMeters({ database, numCtx: 8192, audience: "writer" });
      expect(after.memoryTokens).toBeGreaterThan(before.memoryTokens);
      expect(after.contextTokens).toBeGreaterThan(before.contextTokens);
      expect(other.memoryTokens).toBe(0);
      expect(after.lastInference).toBeNull();
    } finally {
      database.close();
    }
  });
});

import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { executeMemorySettingsAction, readMemorySettings } from "./memory-settings";
import { aloDataAsync } from "../alo/data-client";

it("separates on-demand memories from persistent role context before paging", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY)");
  try {
    for (const [text, inclusion, audiences] of [
      ["Writer context", "always", ["writer"]],
      ["Conversation context", "always", ["conversational"]],
      ["On-demand fact", "on_demand", ["writer"]],
    ] as const) {
      expect((await executeMemorySettingsAction(database, "memory.add", { text, scope: "global", inclusion, audiences })).ok).toBe(true);
    }
    const memories = await readMemorySettings({ inclusion: "on_demand" });
    expect(memories.entries.map((entry) => entry.text)).toEqual(["On-demand fact"]);
    const context = await readMemorySettings({ inclusion: "always", audience: "writer" });
    expect(context.entries.map((entry) => entry.text)).toEqual(["Writer context"]);
    expect(context.more).toBe(false);
    expect(context.usage).toBeDefined();
  } finally {
    database.close();
  }
}, 15000);

it("persists memory edits through the async owner dispatcher and returns usage and entries", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY)");
  try {
    const added = await executeMemorySettingsAction(database, "memory.add", {
      text: "A saved setting",
      scope: "global",
      inclusion: "on_demand",
      audiences: [],
    });
    expect(added.ok).toBe(true);
    if (!added.ok || !added.entry) throw new Error("Missing saved entry");
    const updated = await executeMemorySettingsAction(database, "memory.update", { id: added.entry.id, text: "Updated setting" });
    expect(updated).toMatchObject({ ok: true, entry: { text: "Updated setting" }, usage: expect.any(Object) });
    const removed = await executeMemorySettingsAction(database, "memory.remove", { id: added.entry.id });
    expect(removed.ok).toBe(true);
    expect(await aloDataAsync("memory.settings.read", {})).toMatchObject({ entries: [], usage: expect.any(Object) });
  } finally {
    database.close();
  }
}, 15_000);

it("keeps main-owned thread validation when crossing the async memory boundary", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY); INSERT INTO threads(id) VALUES('known')");
  try {
    const args = { text: "Thread note", scope: "thread", threadId: "known", inclusion: "always", audiences: ["commander"] };
    expect(await executeMemorySettingsAction(database, "memory.add", args)).toMatchObject({ ok: true, entry: { threadId: "known" } });
    expect(await executeMemorySettingsAction(database, "memory.add", { ...args, threadId: "unknown" })).toMatchObject({ ok: false });
  } finally {
    database.close();
  }
}, 15_000);

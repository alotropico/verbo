import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatPlaceholderTitle } from "../../shared/thread-title";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createTurnController } from "../runtime/controller";
import { createTurnDispatcher } from "../runtime/turn-dispatcher";
import { createThreadMiniatures } from "./thread-miniatures";

vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: (png: Buffer) => ({
      isEmpty: () => !png.length,
      resize: ({ width, height }: { width: number; height: number }) => ({
        toPNG: () => Buffer.from(`${width}x${height}:${png.toString()}`),
      }),
    }),
  },
}));

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateDatabase(db, VERBO_MIGRATIONS);
  db.exec("INSERT INTO threads(id,title,created_at,updated_at) VALUES('a','Snow fox',1,1),('b','Forest',2,2)");
});
afterEach(() => db.close());

async function reply(stop: "completed" | "cancelled" = "completed"): Promise<void> {
  const controller = createTurnController({
    database: db,
    dispatcher: createTurnDispatcher(db),
    work: async ({ emit }) => {
      emit({ type: "delta", text: "Private answer" });
      return { stop };
    },
  });
  await controller.admitTurn(
    {
      threadId: "a",
      userMessageId: "question",
      assistantMessageId: "answer",
      source: "typed",
      admission: "immediate",
      text: "Private question",
      attachmentIds: [],
    },
    () => {},
  ).completion;
}

it.each(["title", "reply"])("generates once when the %s arrives first, using only the stored title", async (first) => {
  const generate = vi.fn(async () => Buffer.from("png"));
  const changed = vi.fn();
  const miniatures = createThreadMiniatures(db, changed, generate);
  if (first === "reply") {
    db.prepare("UPDATE threads SET title=? WHERE id='a'").run(chatPlaceholderTitle("a"));
    await reply();
  }
  miniatures.generateInitial("a");
  expect(miniatures.read("a").generating).toBe(false);
  if (first === "reply") db.exec("UPDATE threads SET title='Snow fox' WHERE id='a'");
  else await reply();
  miniatures.generateInitial("a");
  expect(miniatures.read("a").generating).toBe(true);
  miniatures.generateInitial("a");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  const reloaded = createThreadMiniatures(db, changed, generate);
  reloaded.generateInitial("a");
  expect(reloaded.read("a").src).toBe("data:image/png;base64," + Buffer.from("96x96:png").toString("base64"));
  expect(reloaded.read("a", "original")).toEqual({ generating: false, paletteIndex: 0, src: "data:image/png;base64,cG5n" });
  expect(generate).toHaveBeenCalledExactlyOnceWith("Snow fox", 0, expect.any(AbortSignal));
});

it.each(["title", "reply"])("distinguishes a settled fallback from a pending title when %s finishes first", async (first) => {
  const title = chatPlaceholderTitle("a");
  db.prepare("UPDATE threads SET title=? WHERE id='a'").run(title);
  const generate = vi.fn(async () => Buffer.from("png"));
  const service = createThreadMiniatures(db, vi.fn(), generate);
  if (first === "title") service.titleSaved("a", title);
  await reply();
  service.generateInitial("a");
  if (first === "reply") {
    expect(service.read("a").generating).toBe(false);
    service.titleSaved("a", title);
  }
  await vi.waitFor(() => expect(generate).toHaveBeenCalledExactlyOnceWith(title, 0, expect.any(AbortSignal)));
});

it("uses creation order for placeholders and keeps the same colors on rename, deletion of a neighbor, and regeneration", async () => {
  const generate = vi.fn(async () => Buffer.from("png"));
  const service = createThreadMiniatures(db, vi.fn(), generate);
  expect(service.read("a").paletteIndex).toBe(0);
  expect(service.read("b").paletteIndex).toBe(1);
  await service.regenerate("b");
  expect(generate).toHaveBeenLastCalledWith("Forest", 1, expect.any(AbortSignal));
  db.exec("DELETE FROM threads WHERE id='a'; UPDATE threads SET title='Ocean', updated_at=5 WHERE id='b'");
  const reloaded = createThreadMiniatures(db, vi.fn(), generate);
  expect(reloaded.read("b").paletteIndex).toBe(1);
  await reloaded.regenerate("b");
  expect(generate).toHaveBeenLastCalledWith("Ocean", 1, expect.any(AbortSignal));
});

it("ignores cancelled responses", async () => {
  await reply("cancelled");
  const service = createThreadMiniatures(db, vi.fn());
  service.generateInitial("a");
  expect(service.read("a").generating).toBe(false);
});

it("allows retry after failure and preserves the previous image on failed regeneration", async () => {
  await reply();
  const generate = vi.fn(async (): Promise<Buffer> => {
    throw new Error("unavailable");
  });
  const service = createThreadMiniatures(db, vi.fn(), generate);
  service.generateInitial("a");
  await vi.waitFor(() => expect(service.read("a").generating).toBe(false));
  service.generateInitial("a");
  expect(service.read("a").src).toBeNull();
  db.exec("UPDATE threads SET title='New title' WHERE id='a'");
  generate.mockResolvedValueOnce(Buffer.from("new"));
  expect(await service.regenerate("a")).toBe(true);
  expect(await service.regenerate("a")).toBe(false);
  expect(service.read("a", "original").src).toBe("data:image/png;base64,bmV3");
  expect(service.read("a").src).toBe("data:image/png;base64," + Buffer.from("96x96:new").toString("base64"));
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate).toHaveBeenLastCalledWith("New title", 0, expect.any(AbortSignal));
});

it("coalesces duplicate clicks, serializes jobs and discards deleted chats", async () => {
  let finish!: (value: Buffer) => void;
  const generate = vi.fn(
    () =>
      new Promise<Buffer>((resolve) => {
        finish = resolve;
      }),
  );
  const service = createThreadMiniatures(db, vi.fn(), generate);
  const a = service.regenerate("a");
  expect(service.regenerate("a")).toBe(a);
  const b = service.regenerate("b");
  await Promise.resolve();
  expect(generate).toHaveBeenCalledTimes(1);
  expect(service.read("b").generating).toBe(true);
  db.exec("DELETE FROM threads WHERE id='a'");
  finish(Buffer.from("stale"));
  expect(await a).toBe(false);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  finish(Buffer.from("forest"));
  expect(await b).toBe(true);
  expect(service.read("a").src).toBeNull();
});

it("keeps one worker across window replacement and skips jobs from closed windows", async () => {
  let finish!: (image: Buffer) => void;
  const generate = vi.fn(
    () =>
      new Promise<Buffer>((resolve) => {
        finish = resolve;
      }),
  );
  const previous = createThreadMiniatures(db, vi.fn(), generate);
  const active = previous.regenerate("a");
  const cancelled = previous.regenerate("b");
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  previous.dispose();

  const next = createThreadMiniatures(db, vi.fn(), generate);
  const waiting = next.regenerate("b");
  await Promise.resolve();
  expect(generate).toHaveBeenCalledTimes(1);
  expect(next.read("b").generating).toBe(true);

  finish(Buffer.from("discarded"));
  expect(await active).toBe(false);
  expect(await cancelled).toBe(false);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  finish(Buffer.from("forest"));
  expect(await waiting).toBe(true);
  expect(next.read("a").src).toBeNull();
});

it("opens a v25 thumbnail as the original until the next generation", async () => {
  db.exec("ALTER TABLE thread_miniatures DROP COLUMN original_png; UPDATE schema_version SET version=25");
  db.prepare("INSERT INTO thread_miniatures(thread_id,png) VALUES(?,?)").run("a", Buffer.from("old"));
  migrateDatabase(db, VERBO_MIGRATIONS);
  const service = createThreadMiniatures(db, vi.fn(), async () => Buffer.from("new"));
  expect(service.read("a", "original").src).toBe("data:image/png;base64,b2xk");
  expect(await service.regenerate("a")).toBe(true);
  expect(service.read("a", "original").src).toBe("data:image/png;base64,bmV3");
  expect(service.read("a").src).not.toBe(service.read("a", "original").src);
});

it("upgrades existing chats without starting background jobs on subsequent replies", async () => {
  db.exec("DROP TABLE thread_miniatures; UPDATE schema_version SET version=24");
  await reply();
  migrateDatabase(db, VERBO_MIGRATIONS);
  const service = createThreadMiniatures(db, vi.fn(), async () => Buffer.from("manual"));
  service.generateInitial("a");
  expect(service.read("a")).toEqual({ src: null, generating: false, paletteIndex: 0 });
  expect(await service.regenerate("a")).toBe(true);
});

import { nativeImage } from "electron";
import type { DatabaseSync } from "node:sqlite";
import type { ThreadMiniature } from "../../shared/storage-ipc";
import { chatPlaceholderTitle } from "../../shared/thread-title";
import { generateMiniaturePng } from "../alo/image-generation";

type ThreadMiniatures = {
  read: (id: string, size?: "thumbnail" | "original") => ThreadMiniature;
  setAutomaticEnabled: (enabled: boolean) => void;
  regenerate: (id: string) => Promise<boolean>;
  generateInitial: (id: string) => void;
  titleSaved: (id: string, title: string) => void;
  forget: (id: string) => void;
  dispose: () => void;
};

// Keep the queue across window recreation. A previous worker may still be exiting.
let queue = Promise.resolve();

export function createThreadMiniatures(
  db: DatabaseSync,
  changed: (threadId: string) => void,
  generate = generateMiniaturePng,
): ThreadMiniatures {
  const pending = new Map<string, { job: Promise<boolean>; signal: AbortSignal }>();
  // Verbo can finish titling with the same glyphs used during initialization.
  const settledFallbacks = new Set<string>();
  const shutdown = new AbortController();
  let automatic = new AbortController();

  function setAutomaticEnabled(enabled: boolean): void {
    if (shutdown.signal.aborted || enabled === !automatic.signal.aborted) return;
    if (enabled) {
      automatic = new AbortController();
      return;
    }
    automatic.abort();
    // Allow manual clicks immediately, even if a cancelled job was still queued.
    for (const [id, entry] of pending) {
      if (entry.signal !== automatic.signal) continue;
      pending.delete(id);
      changed(id);
    }
  }

  function read(id: string, size: "thumbnail" | "original" = "thumbnail"): ThreadMiniature {
    // Older chats have only the 96px PNG. Read originals only when opening the dialog.
    const column = size === "original" ? "COALESCE(m.original_png, m.png)" : "m.png";
    // The thread's insertion order exists before the first reply and survives sidebar reordering.
    const row = db
      .prepare(
        `SELECT t.rowid - 1 AS palette_index, ${column} AS png
      FROM threads t LEFT JOIN thread_miniatures m ON m.thread_id = t.id WHERE t.id = ?`,
      )
      .get(id);
    const png = row?.png;
    return {
      src: png instanceof Uint8Array ? `data:image/png;base64,${Buffer.from(png).toString("base64")}` : null,
      generating: pending.has(id),
      paletteIndex: Number(row?.palette_index ?? 0),
    };
  }

  // Local image models are large. Queue different chats and coalesce repeated clicks.
  function enqueue(id: string, signal: AbortSignal): Promise<boolean> {
    const current = pending.get(id);
    if (current) return current.job;
    const job = queue
      .then(async () => {
        if (signal.aborted) return false;
        const thread = db.prepare("SELECT title, rowid - 1 AS palette_index FROM threads WHERE id = ?").get(id);
        if (typeof thread?.title !== "string") return false;
        const png = await generate(thread.title, Number(thread.palette_index), signal);
        if (signal.aborted) return false;
        const original = nativeImage.createFromBuffer(png);
        if (original.isEmpty()) return false;
        const thumbnail = original.resize({ width: 96, height: 96, quality: "best" }).toPNG();
        return (
          db.prepare("UPDATE thread_miniatures SET png = ?, original_png = ? WHERE thread_id = ?").run(thumbnail, png, id).changes === 1
        );
      })
      .catch(() => false)
      .finally(() => {
        if (pending.get(id)?.signal !== signal) return;
        pending.delete(id);
        if (!shutdown.signal.aborted) changed(id);
      });
    pending.set(id, { job, signal });
    queue = job.then(() => undefined);
    changed(id);
    return job;
  }

  function regenerate(id: string): Promise<boolean> {
    db.prepare("INSERT OR IGNORE INTO thread_miniatures(thread_id) SELECT id FROM threads WHERE id = ?").run(id);
    return enqueue(id, shutdown.signal);
  }

  // The title and the first saved answer can arrive in either order. Claim once,
  // without changing the thread's timestamp or retrying failures on later turns.
  function generateInitial(id: string): void {
    const claimed = db
      .prepare(
        `
      INSERT INTO thread_miniatures(thread_id)
      SELECT id FROM threads t
      WHERE id = ? AND (? OR title <> ?)
        AND NOT EXISTS (SELECT 1 FROM thread_miniatures WHERE thread_id = t.id)
        AND EXISTS (
          SELECT 1 FROM messages m JOIN turn_events e ON e.message_id = m.id
          WHERE m.thread_id = t.id AND m.role = 'assistant' AND e.kind = 'finalization'
            AND json_extract(e.payload_json, '$.state') = 'saved'
            AND json_extract(e.payload_json, '$.stop') = 'completed'
        )
    `,
      )
      .run(id, Number(settledFallbacks.has(id)), chatPlaceholderTitle(id));
    if (claimed.changes) {
      settledFallbacks.delete(id);
      // Leave skipped first replies claimed so re-enabling never triggers a backlog.
      if (!automatic.signal.aborted) void enqueue(id, automatic.signal);
    }
  }

  function titleSaved(id: string, title: string): void {
    if (title === chatPlaceholderTitle(id)) settledFallbacks.add(id);
    generateInitial(id);
  }

  return {
    read,
    setAutomaticEnabled,
    regenerate,
    generateInitial,
    titleSaved,
    forget: (id) => settledFallbacks.delete(id),
    dispose: () => {
      shutdown.abort();
      automatic.abort();
    },
  };
}

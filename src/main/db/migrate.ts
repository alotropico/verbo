import { DatabaseSync } from "node:sqlite";
import { APP_SCHEMA } from "./app-schema";
export type MigrationStep = {
  version: number;
  up: (database: DatabaseSync) => void;
};
export const VERBO_MIGRATIONS: readonly MigrationStep[] = [
  {
    version: 24,
    up: (database) => {
      if (
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_entries'",
          )
          .get()
      )
        throw new Error(
          "This legacy profile needs the verified Alo cutover before opening. Its saved data has not been changed.",
        );
      database.exec(APP_SCHEMA);
    },
  },
  {
    version: 25,
    up: (database) => {
      // A row marks a first reply already handled, even if Alo was unavailable.
      database.exec(`
        CREATE TABLE thread_miniatures (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          png BLOB
        );
        INSERT INTO thread_miniatures(thread_id)
          SELECT DISTINCT thread_id FROM messages WHERE role = 'assistant';
      `);
    },
  },
  {
    version: 26,
    up: (database) => {
      database.exec("ALTER TABLE thread_miniatures ADD COLUMN original_png BLOB");
    },
  },
  {
    version: 27,
    up: (database) => {
      database.exec(`
        CREATE TABLE thread_token_usage (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          message_id TEXT,
          model TEXT NOT NULL,
          family TEXT,
          input INTEGER NOT NULL,
          output INTEGER NOT NULL,
          estimated_input INTEGER NOT NULL,
          estimated_output INTEGER NOT NULL,
          estimated_total INTEGER NOT NULL
        );
        CREATE INDEX idx_thread_token_usage ON thread_token_usage(thread_id,message_id);
      `);
    },
  },
];
export function backupDatabase(
  database: DatabaseSync,
  destination: string,
): void {
  database.exec("PRAGMA wal_checkpoint(FULL);");
  database.prepare("VACUUM INTO ?").run(destination);
}

function readVersion(database: DatabaseSync): number {
  database.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`,
  );
  const row = database
    .prepare(`SELECT version FROM schema_version LIMIT 1`)
    .get() as { version: number } | undefined;
  if (!row) {
    database.prepare(`INSERT INTO schema_version(version) VALUES (0)`).run();
    return 0;
  }
  return row.version;
}

export function migrateDatabase(
  database: DatabaseSync,
  steps: readonly MigrationStep[],
  backupTo?: (fromVersion: number, toVersion: number) => string,
): number {
  database.exec("PRAGMA foreign_keys = ON;");
  let version = readVersion(database);
  const pending = steps
    .filter((step) => step.version > version)
    .sort((left, right) => left.version - right.version);
  if (pending.length === 0) return version;
  const destination = backupTo?.(
    version,
    pending[pending.length - 1]?.version ?? version,
  );
  if (destination && version > 0) backupDatabase(database, destination);
  for (const step of pending) {
    database.exec("BEGIN");
    try {
      step.up(database);
      database
        .prepare(`UPDATE schema_version SET version = ?`)
        .run(step.version);
      database.exec("COMMIT");
      version = step.version;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  return version;
}

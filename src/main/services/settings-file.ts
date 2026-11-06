import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const pending = new Map<string, Promise<unknown>>();

/** Order reads and writes per file; a rejected write must not block subsequent requests. */
function ordered<Value>(file: string, operation: () => Promise<Value>): Promise<Value> {
  const result = (pending.get(file) ?? Promise.resolve()).catch(() => undefined).then(operation);
  pending.set(file, result);
  void result
    .finally(() => {
      if (pending.get(file) === result) pending.delete(file);
    })
    .catch(() => undefined);
  return result;
}

async function read<Value>(file: string, recover: (raw: unknown) => Value): Promise<Value> {
  let contents: string;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return recover(undefined);
    throw new Error("Saved settings could not be read. No settings were overwritten; check file access and try again.", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}`;
    await copyFile(file, backup);
    throw new Error(
      `Saved settings contain invalid JSON. The original was kept and a backup was saved at ${backup}. Repair or restore the file before saving.`,
      { cause: error },
    );
  }
  return recover(raw);
}

export function readSettingsFile<Value>(file: string, recover: (raw: unknown) => Value): Promise<Value> {
  return ordered(file, () => read(file, recover));
}

export function updateSettingsFile<Value>(
  file: string,
  recover: (raw: unknown) => Value,
  update: (current: Value) => Value,
): Promise<Value> {
  return ordered(file, async () => {
    const next = update(await read(file, recover));
    const temporary = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify(next, null, 2), "utf8");
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return next;
  });
}

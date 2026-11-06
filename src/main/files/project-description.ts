import { opendir, lstat, realpath } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

const ignored = new Set([".git", "node_modules", ".cache", ".next", "dist", "out", "build", "coverage", ".tmp"]);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Bounded breadth-first metadata scan. Never reads file contents or follows directory links. */
export async function describeProject(root: string, maxEntries = 5000): Promise<string> {
  if ((await lstat(root)).isSymbolicLink()) throw new Error("Choose a project folder rather than a symbolic link.");
  const canonical = await realpath(root);
  const queue = [{ path: canonical, depth: 0 }];
  const folders: string[] = [];
  const files: string[] = [];
  const extensions = new Map<string, number>();
  let visited = 0;
  let folderCount = 0;
  let fileCount = 0;
  let truncated = false;
  let exhausted = false;
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    const inside = relative(canonical, await realpath(current.path));
    if (inside === ".." || inside.startsWith(`..${sep}`)) continue;
    const directory = await opendir(current.path);
    const entries: import("node:fs").Dirent[] = [];
    for await (const entry of directory) {
      entries.push(entry);
      // Stop huge directories before allocating their entire inventory. Do not report unstable samples.
      if (entries.length > maxEntries - visited) {
        truncated = true;
        exhausted = true;
        break;
      }
    }
    if (exhausted) break;
    entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      visited++;
      if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
      const path = join(current.path, entry.name);
      if (entry.isDirectory()) {
        folderCount++;
        if (current.depth === 0) folders.push(entry.name);
        if (current.depth < 3) queue.push({ path, depth: current.depth + 1 });
        else truncated = true;
      } else if (entry.isFile()) {
        fileCount++;
        if (current.depth === 0) files.push(entry.name);
        const extension = extname(entry.name).toLowerCase() || "no extension";
        extensions.set(extension, (extensions.get(extension) ?? 0) + 1);
      }
    }
  }
  const sample = (items: string[]): string => items.slice(0, 12).join(", ") + (items.length > 12 ? ", …" : "");
  return [
    `${truncated ? "Partial inventory: " : ""}${folderCount} folder${folderCount === 1 ? "" : "s"} and ${fileCount} file${fileCount === 1 ? "" : "s"}${truncated ? " scanned (up to 4 folder levels and 5,000 entries)" : ""}.`,
    `Top-level folders: ${sample(folders) || "none"}.`,
    `Top-level files: ${sample(files) || "none"}.`,
    `Extensions: ${
      [...extensions]
        .sort(([a, n], [b, m]) => m - n || compare(a, b))
        .slice(0, 15)
        .map(([extension, count]) => `${extension} (${count})`)
        .join(", ") || "none"
    }.`,
    "Dependencies, build output, caches and symbolic links excluded.",
  ]
    .join(" ")
    .slice(0, 4000);
}

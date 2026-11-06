import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describeProject } from "./project-description";
import { readProjectDescriptions, saveProjectDescription } from "../services/project-descriptions";

it("generates stable folder, file and extension summaries without scanning dependency folders or linked targets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "verbo-description-"));
  try {
    const root = join(directory, "project");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules"));
    await mkdir(join(directory, "outside"));
    await writeFile(join(root, "src", "b.ts"), "private file content");
    await writeFile(join(root, "src", "a.ts"), "");
    await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(root, "README.md"), "");
    await writeFile(join(root, "node_modules", "ignored.js"), "");
    await writeFile(join(directory, "outside", "secret.txt"), "");
    await symlink(join(directory, "outside"), join(root, "linked"), "junction");
    const description = await describeProject(root);
    expect(await describeProject(root)).toBe(description);
    expect(description).toContain("1 folder and 4 files");
    expect(description).toContain("Top-level folders: src");
    expect(description).toContain("Top-level files: README.md, package.json");
    expect(description).toContain(".ts (2)");
    expect(description).not.toMatch(/secret|private file content|ignored\.js|\.txt/);
    expect(await describeProject(root, 1)).toContain("Partial inventory");
    const file = join(directory, "descriptions.json");
    const id = "00000000-0000-4000-8000-000000000001";
    await saveProjectDescription(file, id, description);
    expect(await readProjectDescriptions(file)).toEqual({ [id]: description });
    await saveProjectDescription(file, id, "Replacement");
    expect((await readProjectDescriptions(file))[id]).toBe("Replacement");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

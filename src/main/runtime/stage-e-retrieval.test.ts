import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openProfile } from "../../../../alo/src/profile/database";
import { createScopeStore } from "../../../../alo/src/profile/stores/scopes";
import { listFiles, searchFiles } from "../../../../alo/src/files/query-engine";
import { parseFrontmatter, classifyDocument } from "../../../../alo/src/files/document-metadata";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Stage E — scoped document retrieval, frontmatter, ignore rules, and typed entities", () => {
  it("parses YAML frontmatter scalars, quoted strings, inline arrays, and block lists", () => {
    const note = `---
title: "El Preferido de Palermo"
type: restaurant
cuisine: 'Parrilla & Bodegón'
rating: 4.8
visited: true
tags: [restaurant, palermo, bodegon]
dishes:
  - Milanesa de bife de chorizo
  - Tortilla de papas
---
# El Preferido

Great neighborhood spot in Palermo.`;

    const parsed = parseFrontmatter(note);
    expect(parsed.title).toBe("El Preferido de Palermo");
    expect(parsed.frontmatter).toEqual({
      title: "El Preferido de Palermo",
      type: "restaurant",
      cuisine: "Parrilla & Bodegón",
      rating: 4.8,
      visited: true,
      tags: ["restaurant", "palermo", "bodegon"],
      dishes: ["Milanesa de bife de chorizo", "Tortilla de papas"],
    });
    expect(parsed.tags).toEqual(["restaurant", "palermo", "bodegon"]);

    const classified = classifyDocument({
      displayPath: "nous:/contexts/places/el-preferido.md",
      extension: "md",
      text: note,
      isVault: true,
    });
    expect(classified).toMatchObject({
      sourceKind: "note",
      documentRole: "entity",
      entityKind: "restaurant",
      title: "El Preferido de Palermo",
    });
  });

  it("enumerates 16 restaurant entity notes in Nous vault fixture while separating 1 schema note and reporting roleCounts", () => {
    mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
    const vaultDir = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-31-nous-vault-"));
    directories.push(vaultDir);

    mkdirSync(join(vaultDir, ".obsidian"), { recursive: true });
    mkdirSync(join(vaultDir, "contexts", "places"), { recursive: true });
    mkdirSync(join(vaultDir, "system", "schemas"), { recursive: true });
    mkdirSync(join(vaultDir, "system", "templates"), { recursive: true });

    // Create 16 restaurant entity notes under contexts/places/
    for (let i = 1; i <= 16; i += 1) {
      const padded = String(i).padStart(2, "0");
      writeFileSync(
        join(vaultDir, "contexts", "places", `restaurant-${padded}.md`),
        `---
title: "Restaurant ${padded}"
type: restaurant
cuisine: Argentine
tags:
  - restaurant
  - buenos-aires
---
# Restaurant ${padded}

Notes about Restaurant ${padded}.`,
        "utf8",
      );
    }

    // Create 1 schema definition note under system/schemas/
    writeFileSync(
      join(vaultDir, "system", "schemas", "restaurant.md"),
      `---
title: "Restaurant Schema"
role: schema
target: restaurant
---
# Restaurant Schema

Defines required fields for restaurant entity notes.`,
      "utf8",
    );

    // Create 1 template note under system/templates/
    writeFileSync(
      join(vaultDir, "system", "templates", "restaurant-template.md"),
      `---
title: "Restaurant Template"
template: true
type: restaurant
---
# {{title}}`,
      "utf8",
    );

    const db = openProfile(":memory:");
    const scopes = createScopeStore(db);
    const saved = scopes.apply({
      removeIds: [],
      updates: [],
      additions: [
        {
          alias: "nous",
          path: vaultDir,
          kind: "obsidian",
          read: true,
          write: true,
          defaultSave: false,
        },
      ],
    });
    expect(saved.ok).toBe(true);

    const enumResult = searchFiles(
      { database: db, store: scopes, actor: "model", threadId: "t-nous" },
      {
        root: "nous:/",
        mode: "content",
        operation: "enumerate",
        query: "restaurant",
        entity: { kind: "restaurant", role: "entity" },
        pageSize: 50,
      },
    );

    expect(enumResult.status).toBe("success");
    const detail = JSON.parse(enumResult.detail ?? "{}") as {
      items: Array<Record<string, unknown>>;
      counts: {
        files: { observed: number; exactTotal: number | null };
        roles?: Record<string, number>;
      };
      page: { returned: number; hasMore: boolean; totalKnown: number | null };
    };

    expect(detail.items).toHaveLength(16);
    expect(detail.page.totalKnown).toBe(16);
    expect(detail.items.every((item) => item.documentRole === "entity")).toBe(true);
    expect(detail.items.every((item) => item.entityKind === "restaurant")).toBe(true);
    expect(detail.items.some((item) => String(item.path).includes("system/schemas"))).toBe(false);
    expect(detail.counts.roles).toEqual({
      entity: 16,
      schema: 1,
      template: 1,
      document: 0,
      unknown: 0,
    });
    db.close();
  });

  it("respects .gitignore, .agents, .cursor, lockfiles, and build outputs in code profile searches", () => {
    mkdirSync(join(process.cwd(), ".tmp", "scratch"), { recursive: true });
    const repoDir = mkdtempSync(join(process.cwd(), ".tmp", "scratch", "2026-10-31-code-repo-"));
    directories.push(repoDir);

    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, ".agents"), { recursive: true });
    mkdirSync(join(repoDir, ".cursor"), { recursive: true });
    mkdirSync(join(repoDir, "dist"), { recursive: true });
    mkdirSync(join(repoDir, "ignored-dir"), { recursive: true });

    writeFileSync(join(repoDir, ".gitignore"), "ignored-dir/\n*.secret.ts\n", "utf8");
    writeFileSync(join(repoDir, "src", "index.ts"), "export const TARGET_TOKEN = 42;\n", "utf8");
    writeFileSync(join(repoDir, "src", "app.min.js"), "const TARGET_TOKEN=42;\n", "utf8");
    writeFileSync(join(repoDir, "src", " hidden.secret.ts".trim()), "export const TARGET_TOKEN = 99;\n", "utf8");
    writeFileSync(join(repoDir, "package-lock.json"), '{"name":"TARGET_TOKEN"}\n', "utf8");
    writeFileSync(join(repoDir, ".agents", "agent.md"), "TARGET_TOKEN in agents\n", "utf8");
    writeFileSync(join(repoDir, ".cursor", "rules.md"), "TARGET_TOKEN in cursor\n", "utf8");
    writeFileSync(join(repoDir, "dist", "bundle.js"), "const TARGET_TOKEN = 42;\n", "utf8");
    writeFileSync(join(repoDir, "ignored-dir", "skipped.ts"), "export const TARGET_TOKEN = 1;\n", "utf8");

    const db = openProfile(":memory:");
    const scopes = createScopeStore(db);
    scopes.apply({
      removeIds: [],
      updates: [],
      additions: [{ alias: "repo", path: repoDir, kind: "projects", read: true, write: false, defaultSave: false }],
    });

    const res = searchFiles(
      { database: db, store: scopes, actor: "model", threadId: "t-code" },
      {
        root: "repo:/",
        mode: "content",
        profile: "code",
        query: "TARGET_TOKEN",
      },
    );
    expect(res.status).toBe("success");
    const detail = JSON.parse(res.detail ?? "{}") as { items: Array<{ path: string; sourceKind?: string }> };
    expect(detail.items.map((item) => item.path)).toEqual(["repo:/src/index.ts"]);
    expect(detail.items[0]?.sourceKind).toBe("code");

    const listRes = listFiles(
      { database: db, store: scopes, actor: "model", threadId: "t-code" },
      {
        root: "repo:/",
        profile: "code",
        entryType: "files",
      },
    );
    const listDetail = JSON.parse(listRes.detail ?? "{}") as { items: Array<{ path: string }> };
    expect(listDetail.items.map((item) => item.path)).toEqual(["repo:/src/index.ts"]);
    db.close();
  });
});

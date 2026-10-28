import { describe, expect, it } from "vitest";
import type { ProjectSettings, RegisteredApplication } from "@shared/application-registration";
import { applicationOptions, projectFormValues, validateProjectDraft } from "./project-table-model";

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const app = (n: number, patch: Partial<RegisteredApplication> = {}): RegisteredApplication =>
  ({
    id: uuid(n),
    name: `App ${n}`,
    aliases: [`app${n}`],
    enabled: true,
    supportedTargets: ["folder"],
    ...patch,
  }) as RegisteredApplication;
const project = {
  id: uuid(100),
  alias: "main",
  path: "C:/p",
  name: "Main",
  aliases: ["main", "extra"],
  enabled: true,
  defaultApplicationId: null,
  favoriteApplicationIds: [],
  write: false,
} as unknown as ProjectSettings;

describe("project table model", () => {
  it("excludes the primary alias from editable aliases", () => {
    expect(projectFormValues(project).aliases).toEqual(["extra"]);
  });

  it("keeps unavailable current references as disabled options", () => {
    const apps = [app(1), app(2, { enabled: false }), app(3, { supportedTargets: ["file"] as never })];
    const options = applicationOptions(apps, [uuid(2), uuid(3), uuid(9), uuid(1)]);
    expect(options).toEqual([
      { value: uuid(1), label: "App 1" },
      { value: uuid(2), label: "App 2 (unavailable)", disabled: true },
      { value: uuid(3), label: "App 3 (unavailable)", disabled: true },
      { value: uuid(9), label: "Removed application (unavailable)", disabled: true },
    ]);
  });

  it("does not duplicate a selected launchable application", () => {
    expect(applicationOptions([app(1)], [uuid(1), uuid(1)])).toHaveLength(1);
  });

  it("validates drafts", () => {
    const valid = projectFormValues(project);
    expect(validateProjectDraft(valid).ok).toBe(true);
    const ids = Array.from({ length: 17 }, (_, i) => uuid(i + 1));
    expect(validateProjectDraft({ ...valid, favoriteApplicationIds: ids }).ok).toBe(false);
    expect(validateProjectDraft({ ...valid, aliases: ["dup", "dup"] }).ok).toBe(false);
    expect(validateProjectDraft({ ...valid, name: "  " }).ok).toBe(false);
  });
});

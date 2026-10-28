import { describe, expect, it } from "vitest";
import type { FileScopeRecord } from "../../shared/files";
import { resolveWorkflowTarget } from "./workflow-target";

const scope: FileScopeRecord = {
  id: "folder",
  alias: "work",
  aliases: ["work"],
  path: "C:/fixture/work",
  read: true,
  write: true,
  defaultSave: true,
  kind: "none",
  createdAt: 1,
  updatedAt: 1,
};
describe("workflow target continuation", () => {
  it.each(["none", "obsidian"] as const)(
    "requires fresh confirmation for changed %s target and consumes it once",
    (kind) => {
      const original = { ...scope, kind };
      const first = resolveWorkflowTarget({
        scopes: [original],
        target: original.id,
        vault: kind === "obsidian",
      });
      const changed = {
        ...original,
        path: "C:/fixture/replacement",
        write: false,
      };
      const input = {
        scopes: [changed],
        target: original.id,
        prior: first.snapshot,
        vault: kind === "obsidian",
      };
      expect(resolveWorkflowTarget(input).question?.required).toBe(true);
      const confirmed = resolveWorkflowTarget({ ...input, answer: "work" });
      expect(confirmed.question).toBeUndefined();
      expect(confirmed.snapshot).toMatchObject({
        path: changed.path,
        write: false,
      });
      expect(
        resolveWorkflowTarget({ ...input, prior: confirmed.snapshot }).question,
      ).toBeUndefined();
      expect(
        resolveWorkflowTarget({
          ...input,
          scopes: [original],
          prior: confirmed.snapshot,
        }).question,
      ).toBeDefined();
    },
  );
  it("does not select a default folder when the retained target was removed or an alias was rebound", () => {
    const first = resolveWorkflowTarget({
      scopes: [scope],
      target: "work",
      vault: false,
    });
    expect(
      resolveWorkflowTarget({
        scopes: [{ ...scope, id: "replacement" }],
        target: scope.id,
        prior: first.snapshot,
        vault: false,
      }).scope,
    ).toBeUndefined();
    expect(
      resolveWorkflowTarget({
        scopes: [{ ...scope, id: "replacement" }],
        target: "work",
        prior: first.snapshot,
        vault: false,
      }).question,
    ).toBeDefined();
  });
  it("asks when multiple candidates match an ambiguous alias instead of silently guessing", () => {
    const s1: FileScopeRecord = { ...scope, id: "scope-a", alias: "project-a", aliases: ["proj", "project-a"] };
    const s2: FileScopeRecord = { ...scope, id: "scope-b", alias: "project-b", aliases: ["proj", "project-b"] };

    const resolved = resolveWorkflowTarget({
      scopes: [s1, s2],
      target: "proj",
      vault: false,
    });

    expect(resolved.scope).toBeUndefined();
    expect(resolved.question?.text).toContain("ambiguous");
    expect(resolved.question?.expected).toMatchObject({
      type: "enum",
      values: ["project-a", "project-b"],
    });
  });

  it("prevents silent redirection on resume when an alias is reassigned to another scope", () => {
    const original: FileScopeRecord = { ...scope, id: "original-id", alias: "shared-alias", aliases: ["shared-alias"] };
    const first = resolveWorkflowTarget({
      scopes: [original],
      target: original.id,
      vault: false,
    });
    expect(first.scope?.id).toBe("original-id");

    // Later: alias is rebound to a new scope "hijacker-id", while original scope was removed or retitled
    const hijacker: FileScopeRecord = { ...scope, id: "hijacker-id", alias: "shared-alias", aliases: ["shared-alias"] };

    const resumeRes = resolveWorkflowTarget({
      scopes: [hijacker],
      target: "shared-alias",
      prior: first.snapshot,
      vault: false,
    });

    // Revalidation strictly targets prior.id ("original-id"). Because "original-id" is missing, it asks rather than silently redirecting to hijacker-id
    expect(resumeRes.scope).toBeUndefined();
    expect(resumeRes.question).toBeDefined();
  });
});

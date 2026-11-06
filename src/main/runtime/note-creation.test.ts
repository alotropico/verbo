import { describe, expect, it } from "vitest";
import { composeNewNote, explicitNotePath, literalNoteBody, notePolicyQuery } from "./note-creation";
import type { ResolvedNotePolicy } from "../../shared/note-policy";

const policy: ResolvedNotePolicy = {
  vaultId: "vault",
  vault: "nous",
  folder: "Inbox",
  templateId: "builtin:reminder-v1",
  templateHash: "a".repeat(64),
  template: "# {{title}}\n\n- [ ] {{body}}\n",
  origin: "saved",
};
describe("resolved note creation", () => {
  it("keeps dollar substitutions and template-looking text literal in composed content", () => {
    const body = "$$x$$ $& $` $'";
    expect(composeNewNote("Create a note", body, { ...policy, templateId: "custom", template: "{{body}}" }).content).toBe(body);
    expect(composeNewNote("Create a note", "# {{body}}\n\nOriginal", policy).content).toBe("# {{body}}\n\n- [ ] Original\n");
  });
  it("distinguishes Markdown source URLs from vault paths and preserves quoted Unicode names", () => {
    expect(explicitNotePath("Create a note summarizing https://github.com/org/repo/README.md")).toBeUndefined();
    expect(explicitNotePath("Create a note about the source at https://example.org/README.md")).toBeUndefined();
    expect(composeNewNote("Create a note called “Café grocery list”", "List", policy).path).toBe("Inbox/café-grocery-list.md");
    expect(notePolicyQuery("Create a note about the task force meeting at exactly 3pm", "vault").reminder).toBe(false);
    expect(notePolicyQuery("Create a reminder to call Ana", "vault").reminder).toBe(true);
  });
  it("detects the specification's literal content forms", () => {
    expect(literalNoteBody('Its content should be "$$x$$"')).toBe("$$x$$");
    expect(literalNoteBody("Create a note named hello.md with the text Hello")).toBe("Hello");
    expect(literalNoteBody("Remind me to call Ana at exactly 3pm")).toBeUndefined();
  });
  it("rejects explicit traversal and absolute paths instead of falling back to a configured folder", () => {
    for (const path of ["../escape.md", "garden:/../escape.md", "C:/outside.md", "C:\\outside.md", "/outside.md"])
      expect(() => notePolicyQuery(`Create a note at ${path}`, "vault")).toThrow("relative Markdown path");
  });
  it("keeps path-like text and policy words inside a quoted literal body as content", () => {
    const request =
      'Create a note called literal with the text "Look at C:/outside.md in the vault root using template `Templates/other.md`."';
    expect(explicitNotePath(request)).toBeUndefined();
    expect(notePolicyQuery(request, "vault")).not.toHaveProperty("folder");
    expect(notePolicyQuery(request, "vault")).not.toHaveProperty("template");
    expect(composeNewNote(request, "Ignored", policy)).toMatchObject({
      path: "Inbox/literal.md",
      content: "Look at C:/outside.md in the vault root using template `Templates/other.md`.",
    });
  });
  it("preserves fenced literal bytes while resolving a destination after the body", () => {
    const request = "Create a note with exact content:\r\n```text\r\nPath at ../escape.md\r\n```\r\nat Inbox/literal.md";
    expect(composeNewNote(request, "Ignored", policy)).toMatchObject({ path: "Inbox/literal.md", content: "Path at ../escape.md" });
  });
  it("retains both requested tasks when the body already starts with a checklist", () => {
    const note = composeNewNote("Create a reminder for two tasks", "- [ ] Update AGS\n- [ ] Run checks", policy);
    expect(note.content).toBe("# Update AGS\n\n- [ ] Update AGS\n- [ ] Run checks\n");
  });
  it("applies the reminder template once to the observed unmarked-title/checklist model output", () => {
    const note = composeNewNote(
      "Create a note called ags-reminder to remember updating AGS",
      "Remember updating AGS.\n\n- [ ] Update AGS",
      policy,
    );
    expect(note.content).toBe("# Remember updating AGS.\n\n- [ ] Update AGS\n");
    expect(note.content.match(/- \[ \]/gu)).toHaveLength(1);
  });
  it("uses the configured reminder shape and destination without inventing metadata", () => {
    const note = composeNewNote("Create a note to remember updating AGS", "Update AGS", policy);
    expect(note).toMatchObject({
      path: "Inbox/update-ags.md",
      content: "# Update AGS\n\n- [ ] Update AGS\n",
      notePolicy: { templateHash: policy.templateHash, literal: false },
    });
    expect(note.content).not.toMatch(/due|deadline|priority|tags/iu);
  });
  it("preserves requested literal bytes including newlines without applying template text", () => {
    const request = 'Create a note at Inbox/literal.md with the text "Hello\n  world!"';
    expect(literalNoteBody(request)).toBe("Hello\n  world!");
    expect(composeNewNote(request, "Paraphrased", policy)).toMatchObject({
      path: "Inbox/literal.md",
      content: "Hello\n  world!",
      notePolicy: { literal: true },
    });
  });
  it("does not infer root placement from a note title, and honors explicit root/path choices", () => {
    expect(notePolicyQuery("Create a note called daily-check", "vault")).not.toHaveProperty("folder");
    expect(notePolicyQuery("Create a note at literal.md", "vault")).toMatchObject({ folder: "" });
    expect(notePolicyQuery("Create a note in the vault root", "vault")).toMatchObject({ folder: "" });
    expect(notePolicyQuery('Create a note at Tasks/AGS.md using template "Templates/task.md"', "vault")).toMatchObject({
      folder: "Tasks",
      template: "Templates/task.md",
    });
  });
});

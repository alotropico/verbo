import { describe, expect, it } from "vitest";
import { invalidNoteDraft, selectNoteSection, bindReminderName, composeNewNote, explicitNoteCreation, explicitNoteReplacement, explicitNotePath, literalNoteBody, notePolicyQuery } from "./note-creation";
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
describe("generated note validation", () => {
  it("distinguishes a generated refusal from normal prose and preserves explicit literal content", () => {
    const error = "I can’t access your Obsidian vault.";
    expect(invalidNoteDraft("# Lunch\n\n" + error)).toBe(true);
    expect(invalidNoteDraft("Sorry, I don't have permission to write files.")).toBe(true);
    expect(invalidNoteDraft("")).toBe(true);
    expect(invalidNoteDraft("Do not order from here again.")).toBe(false);
    expect(invalidNoteDraft("I cannot recommend this restaurant.")).toBe(false);
    expect(composeNewNote('Create a note with the text "' + error + '"', error, policy).content).toBe(error);
  });
});

describe("section boundaries", () => {
  it("preserves front matter, fenced headings, child sections, Unicode, whitespace and mixed line endings", () => {
    const prefix = "\uFEFF---\n## RÉSUMÉ & scope\ntags: []\n---\n# Record\n~~~md\n## Résumé & scope\n~~~\n  ## Résumé & scope ###\r\n\r\n";
    const suffix = "  \r\n\r\n### Context\nLeave $1 intact.\n## End\n";
    const selection = selectNoteSection("Revise Re\u0301sume\u0301 & scope", prefix + "Old." + suffix, "Résumé & Scope");
    expect(selection.kind).toBe("section");
    if (selection.kind !== "section") throw Error("Missing section");
    expect(selection.text).toBe("Old.");
    expect(selection.replace("  First.\nSecond.  ")).toBe(prefix + "First.\r\nSecond." + suffix);
  });
  it("edits a setext section through EOF without adding a trailing newline", () => {
    const selection = selectNoteSection("Revise Q4", "Plan\n====\nQ4\n---\nDraft", "Q4");
    expect(selection.kind === "section" && selection.replace("Done")).toBe("Plan\n====\nQ4\n---\nDone");
  });
  it.each([
    ["## Budget\n## Next\nBody", "Budget"],
    ["## Budget\nDraft\n## Budget\nMore", "Budget"],
    ["## Budget\n~~~js\ncode\n~~~", "Budget"],
    ["## New\nOther", "Budget"],
    ["## Budget\nPrivate\n## Secret\nOther", "Secret"],
  ])("never widens a missing or unsafe selection to the whole document", (source, hint) => {
    expect(selectNoteSection("Edit Budget", source, hint).kind).toBe("unresolved");
  });
  it("does not take the name of a note as a section instruction", () => {
    expect(selectNoteSection("Polish my note Budget", "# Budget\n## Budget\nDraft", "", "Budget").kind).toBe("whole");
  });
});
describe("literal whole-note edits", () => {
  it("preserves the quoted body and leaves selections, conditions and compound requests to Writer", () => {
    expect(explicitNoteReplacement('Change the text to "Lorem ipsum"')).toBe("Lorem ipsum");
    expect(explicitNoteReplacement("Replace the body with “  # Title\r\n$1  ”.")).toBe("  # Title\r\n$1  ");
    for (const request of [
      'Change the heading to "Lorem ipsum"',
      'Change the text "Original" to "Lorem ipsum"',
      'Change the text to "Lorem ipsum" if it is blank',
      'Change the text to "One" and add "Two"',
      'Do not change the text to "New"',
    ]) expect(explicitNoteReplacement(request)).toBeUndefined();
  });
});

describe("resolved note creation", () => {
  it("keeps an explicit note name separate from a proposed folder", () => {
    const draft = { workflowId: "reminder" as const, task: "Check visa rules", folder: "Travel" };
    expect(bindReminderName("Create a reminder called Travel to check visa rules", draft))
      .toMatchObject({ title: "Travel", folder: undefined });
    expect(bindReminderName("In Travel create a reminder called Travel to check visa rules", draft))
      .toMatchObject({ title: "Travel", folder: "Travel" });
  });
  it("recognizes only standalone literal requests and keeps quoted instructions out of routing", () => {
    const request = 'Create a note called “Plan” in my Obsidian Garden vault with the text “Use the Other vault.”';
    expect(explicitNoteCreation(request)).toEqual({ vault: "garden", body: "Use the Other vault." });
    expect(explicitNoteCreation("Do not " + request)).toBeUndefined();
    expect(explicitNoteCreation(request + " Only if I confirm.")).toBeUndefined();
    expect(explicitNoteCreation(request + " Delete the original.")).toBeUndefined();
    expect(explicitNoteCreation(request.replace("Garden", "Garden or Other"))).toBeUndefined();
  });
  it("keeps dollar substitutions and template-looking text literal in composed content", () => {
    const body = "$$x$$ $& $` $'";
    expect(composeNewNote("Create a note", body, { ...policy, templateId: "custom", template: "{{body}}" }).content).toBe(body);
    expect(composeNewNote("Create a note", "# {{body}}\n\nOriginal", policy).content).toBe("# {{body}}\n\n- [ ] Original\n");
  });
  it("restores a plain draft title only when supported by the requested name", () => {
    const basic = { ...policy, templateId: "builtin:note-v1", template: "{{body}}" };
    expect(composeNewNote("Create a note named Winter Plans. Add tasks.", "Winter Plans: Book a train.", basic))
      .toMatchObject({ path: "Inbox/winter-plans.md", content: "# Winter Plans\n\nBook a train." });
    expect(composeNewNote("Create a note named Winter.", "Winter Plans: Book a train.", basic).path).toBe("Inbox/winter.md");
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
  it("retains quoted filenames with spaces and checks them as vault-relative paths", () => {
    for (const quoted of ['"Spring Atlas.md"', "“Spring Atlas.md”", "'Spring Atlas.md'", "`Spring Atlas.md`"]) {
      const request = "Create a note at " + quoted + ".";
      expect(explicitNotePath(request)).toBe("Spring Atlas.md");
      expect(notePolicyQuery(request, "vault")).toMatchObject({ folder: "" });
      expect(composeNewNote(request, "# Other title", policy).path).toBe("Spring Atlas.md");
    }
    expect(explicitNotePath('Create a note at "Journal/Summer Plans.md"')).toBe("Journal/Summer Plans.md");
    for (const path of ["../Other file.md", "C:/Other file.md", "/Other file.md"])
      expect(() => explicitNotePath('Create a note at "' + path + '"')).toThrow("relative Markdown path");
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
  it.each(["vault's root", "vault’s root"])("recognizes a named %s outside the literal note body", (destination) => {
    const request = `Create a note in my Obsidian Nous ${destination}.`;
    expect(notePolicyQuery(request, "nous")).toEqual({ vault: "nous", folder: "", reminder: false });
    expect(notePolicyQuery(`Create a note with the text "In my ${destination}."`, "nous")).not.toHaveProperty("folder");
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

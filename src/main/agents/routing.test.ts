import type { ProjectRoutingProjection } from "./preparation/project-projector";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { RoutingInventory, FolderCard } from "../files/routing-inventory";
import {
  groundedReminderTask,
  qualifiedFileScope,
  bindFolderDecision,
  bindVaultRouting,
  bindWebRouting,
  determineWebAvailability,
} from "./routing";
import { createRegistry, type Capability } from "../test-support/registry";
const garden: FolderCard = {
  id: "garden-id",
  aliases: ["garden"],
  kind: "obsidian",
  description: "",
  read: true,
  write: true,
  defaultSave: false,
  available: true,
  directories: [],
  truncated: false,
};
const inventory: RoutingInventory = {
  folders: [garden, { ...garden, id: "office-id", aliases: ["office"] }],
  generation: 1,
  refreshedAt: 1,
  truncated: false,
};
describe("trusted vault routing binding", () => {
  it.each([
    "Create a note in my vault saying there is a standup at 9",
    "Is there a note about invoices in my vault?",
    "Create a note saying there is a standup at 9",
  ])("does not treat note content or existential there as a vault destination: %s", (request) => {
    expect(bindFolderDecision({ kind: "new", workflowId: "obsidian" }, request, inventory,
      { selectedVaultId: "office-id" })).toMatchObject({ kind: "clarify" });
  });
  it.each(["Save there", "Save it there", "Save the prepared note there", "Create a note there", "Put it in there", "Use that vault"])(
    "retains an explicit contextual destination: %s", (request) => {
      expect(bindFolderDecision({ kind: "new", workflowId: "obsidian" }, request, inventory,
        { selectedVaultId: "office-id" })).toMatchObject({ targetHint: "office-id" });
    },
  );
  it("requires a retained branch selection for contextual references and lets explicit names override it", () => {
    const decision = { kind: "new", workflowId: "obsidian", targetHint: "garden" } as const;
    expect(bindFolderDecision(decision, "Save the prepared note there", inventory)).toMatchObject({ kind: "clarify" });
    expect(bindFolderDecision(decision, "Save the prepared note there", inventory, { selectedVaultId: "office-id" })).toMatchObject({ targetHint: "office-id" });
    expect(bindFolderDecision(decision, "Save in garden", inventory, { selectedVaultId: "office-id" })).toMatchObject({ targetHint: "garden-id" });
    expect(bindFolderDecision(decision, "Create a note in my vault", inventory, { selectedVaultId: "office-id" })).toMatchObject({ kind: "clarify" });
    expect(bindFolderDecision(decision, "Save it there", inventory, { selectedVaultId: "removed" })).toMatchObject({ kind: "clarify" });
  });
  it("asks among unnamed vaults even when the model invents a valid alias", () => {
    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "obsidian", targetHint: "garden" },
        "Put these meeting notes into a vault",
        inventory,
      ),
    ).toMatchObject({ kind: "clarify" });
  });
  it.each(["garden", "garden-id"])("keeps an unmentioned model target %s ambiguous through folder binding", (targetHint) => {
    expect(
      bindFolderDecision(
        { kind: "new", workflowId: "obsidian", targetHint },
        "Put these meeting notes into a vault",
        inventory,
      ),
    ).toMatchObject({ kind: "clarify" });
  });
  it("binds the sole explicit alias and excludes partial alias matches", () => {
    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "obsidian", targetHint: "garden" },
        "Save in office:/Inbox/Note.md",
        inventory,
      ),
    ).toMatchObject({ targetHint: "office-id" });
    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "obsidian" },
        "Save in gardening",
        inventory,
      ),
    ).toMatchObject({ kind: "clarify" });
  });
  it("selects the sole configured vault without applying a generic default", () => {
    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "obsidian" },
        "Save in a vault",
        { ...inventory, folders: [garden] },
      ),
    ).toMatchObject({ targetHint: "garden-id" });
    expect(
      bindVaultRouting(
        { kind: "new", workflowId: "commander" },
        "Save a normal file",
        inventory,
      ),
    ).toEqual({ kind: "new", workflowId: "commander" });
  });
});

const desktop: FolderCard = {
  ...garden,
  id: "desktop-id",
  aliases: ["desktop"],
  kind: "none",
  description: "",
  directories: ["agent-files"],
};
const desktopInventory: RoutingInventory = {
  folders: [desktop, garden],
  generation: 1,
  refreshedAt: 1,
  truncated: false,
};
describe("listed directory destinations", () => {
  it("binds explicit locations locally without treating topics as locations", () => {
    const decision = { kind: "new", workflowId: "commander" } as const;
    expect(bindFolderDecision(decision, "List directories in desktop", desktopInventory)).toMatchObject({ targetHint: desktop.id });
    expect(bindFolderDecision(decision, "Read garden:/note.md", desktopInventory)).toMatchObject({ targetHint: garden.id });
    expect(bindFolderDecision(decision, "List desktop features", desktopInventory)).toEqual(decision);
    expect(bindFolderDecision(decision, "Count projects in the vault", inventory)).toMatchObject({ kind: "clarify" });
  });

  it("binds a subdirectory hint to the parent folder", () => {
    expect(
      bindFolderDecision(
        { kind: "new", workflowId: "commander", targetHint: "agent-files" },
        "agent-files",
        desktopInventory,
      ),
    ).toMatchObject({ workflowId: "commander", targetHint: "desktop-id" });
    expect(
      bindFolderDecision(
        {
          kind: "new",
          workflowId: "commander",
          targetHint: "the 'agent-files' subfolder within it",
        },
        "the 'agent-files' subfolder within it",
        desktopInventory,
      ),
    ).toMatchObject({ targetHint: "desktop-id" });
  });
  it("selects the parent folder instead of asking folder versus subdirectory", () => {
    expect(
      bindFolderDecision(
        {
          kind: "clarify",
          question:
            "Which folder should I use for this operation: the 'desktop' folder or the 'agent-files' subfolder within it?",
        },
        "Move all files nested within subfolders on C:\\Users\\Leandro\\Desktop\\agent-files to the root of it",
        desktopInventory,
      ),
    ).toEqual({
      kind: "new",
      workflowId: "commander",
      targetHint: "desktop-id",
    });
  });
  it("keeps an alias and a different folder's directory ambiguous", () => {
    expect(
      bindFolderDecision(
        { kind: "clarify", question: "Which folder?" },
        "Save in office:/Inbox/Note.md",
        {
          ...inventory,
          folders: [
            ...inventory.folders,
            { ...desktop, directories: ["Inbox"] },
          ],
        },
      ),
    ).toMatchObject({ kind: "clarify" });
  });
  describe("registered-project awareness (R-08)", () => {
    const projection = (overrides: Partial<ProjectRoutingProjection> = {}): ProjectRoutingProjection => ({
      candidates: [
        { id: "proj-atlas", alias: "Atlas", aliases: ["Atlas", "atlas-scope"], kind: "project", effectiveRead: true, effectiveWrite: false, registered: true, scopeId: "scope-atlas", scopeAlias: "atlas-scope" },
        { id: "proj-nolink", alias: "Nolink", aliases: ["Nolink"], kind: "project", effectiveRead: false, effectiveWrite: false, registered: true },
      ],
      sourceVersion: "v",
      totalAvailable: 2,
      omittedCount: 0,
      generation: 1,
      complete: true,
      ambiguousAliases: [],
      estimatedTokens: 100,
      ...overrides,
    });
    const decide = (hint: string, projects: Parameters<typeof bindFolderDecision>[3]): ReturnType<typeof bindFolderDecision> =>
      bindFolderDecision({ kind: "new", workflowId: "commander", targetHint: hint }, "What projects do you know of ATM?", desktopInventory, projects);

    it("clarifies an unavailable named project before a source lookup can reach public search", () => {
      for (const name of ["Nolink", "Missing"]) {
        const request = "In my " + name + " project, find where dispatch is implemented.";
        expect(bindFolderDecision({ kind: "new", workflowId: "commander" }, request, desktopInventory, { projection: projection() }))
          .toMatchObject({ kind: "clarify", question: expect.stringContaining(name) });
      }
    });

    it("drops an invented hint (shorthand such as ATM) when discovery is complete, instead of inventing a folder target", () => {
      expect(decide("ATM", { projection: projection() })).toEqual({ kind: "new", workflowId: "commander" });
    });
    it("positive control: an exact registered alias with read access selects its scope", () => {
      expect(decide("Atlas", { projection: projection() })).toEqual({ kind: "new", workflowId: "commander", targetHint: "scope-atlas" });
      expect(decide("proj-atlas", { projection: projection() })).toMatchObject({ targetHint: "scope-atlas" });
    });
    it("registration alone never grants a folder target", () => {
      expect(decide("Nolink", { projection: projection() })).toEqual({ kind: "new", workflowId: "commander" });
    });
    it("clarifies truthfully for ambiguous aliases, truncated discovery and unavailable discovery", () => {
      expect(decide("atlas", { projection: projection({ ambiguousAliases: ["atlas"] }) })).toMatchObject({ kind: "clarify", question: expect.stringContaining("more than one") });
      expect(decide("Unknown", { projection: projection({ complete: false, omittedCount: 5 }) })).toMatchObject({ kind: "clarify", question: expect.stringContaining("only see part") });
      expect(decide("Unknown", { unavailable: "stale_state" })).toMatchObject({ kind: "clarify", question: expect.stringContaining("try again") });
      expect(decide("Unknown", {})).toMatchObject({ kind: "clarify" });
    });
    it("still rejects an unknown hint for vault (obsidian) workflows", () => {
      expect(() =>
        bindFolderDecision({ kind: "new", workflowId: "obsidian", targetHint: "missing" }, "missing", desktopInventory, { projection: projection() }),
      ).toThrow(/target hint/u);
    });
  });
});

describe("web availability routing and state qualification", () => {
  const emptyRegistry = createRegistry([]);
  const webCapability: Capability = {
    id: "web.search",
    description: "Search the web",
    kind: "read",
    approval: "none",
    example: { query: "test" },
    args: z.object({ query: z.string() }),
    execute: () => ({ action: "web.search", status: "success", summary: "ok" }),
  };
  const webRegistry = createRegistry([webCapability]);

  it("determines absent, disabled, temporarily offline, and ready states accurately", () => {
    expect(determineWebAvailability(emptyRegistry)).toBe("absent");
    expect(determineWebAvailability(webRegistry, { enabled: false })).toBe("disabled");
    expect(determineWebAvailability(webRegistry, { enabled: true, ready: false })).toBe("offline");
    expect(determineWebAvailability(webRegistry, { enabled: true, ready: true })).toBe("ready");
    expect(determineWebAvailability(webRegistry)).toBe("ready");
  });

  it("redirects absent or disabled web search requests to conversational", () => {
    const absentDecision = bindWebRouting(
      { kind: "new", workflowId: "commander" },
      "Search the web for documentation",
      "absent",
    );
    expect(absentDecision).toEqual({ kind: "new", workflowId: "conversational" });

    const disabledDecision = bindWebRouting(
      { kind: "new", workflowId: "commander" },
      "Look up online how to build Electron apps",
      "disabled",
    );
    expect(disabledDecision).toEqual({ kind: "new", workflowId: "conversational" });
  });

  it("preserves commander for temporarily offline and ready states", () => {
    const offlineDecision = bindWebRouting(
      { kind: "new", workflowId: "commander" },
      "Search the web for documentation",
      "offline",
    );
    expect(offlineDecision).toEqual({ kind: "new", workflowId: "commander" });

    const readyDecision = bindWebRouting(
      { kind: "new", workflowId: "commander" },
      "Search the web for documentation",
      "ready",
    );
    expect(readyDecision).toEqual({ kind: "new", workflowId: "commander" });
  });

  it("preserves local inventory and non-web actions as commander across all web states", () => {
    for (const state of ["absent", "disabled", "offline", "ready"] as const) {
      expect(
        bindWebRouting(
          { kind: "new", workflowId: "commander" },
          "What local projects do you know of?",
          state,
        ),
      ).toEqual({ kind: "new", workflowId: "commander" });

      expect(
        bindWebRouting(
          { kind: "new", workflowId: "commander", targetHint: "work" },
          "List PDF files in work",
          state,
        ),
      ).toEqual({ kind: "new", workflowId: "commander", targetHint: "work" });
    }
  });

  it("preserves general conversation as conversational across all web states", () => {
    for (const state of ["absent", "disabled", "offline", "ready"] as const) {
      expect(
        bindWebRouting(
          { kind: "new", workflowId: "conversational" },
          "Hello, explain what Obsidian is",
          state,
        ),
      ).toEqual({ kind: "new", workflowId: "conversational" });
    }
  });
});

describe("reminder wording", () => {
  const draft = { workflowId: "reminder" as const, task: "Rotate keys" };
  it("keeps the proposed verb form for a complete task", () => {
    expect(groundedReminderTask("Remember rotating keys", draft)).toBe("Rotate keys");
  });
  it("retains missing timing and ignores invented labels", () => {
    expect(groundedReminderTask("Remember rotating keys tomorrow", draft)).toBe("Remember rotating keys tomorrow");
    expect(groundedReminderTask("Remind me to rotate keys tomorrow.", draft)).toBe("rotate keys tomorrow");
    expect(groundedReminderTask("Renew membership next week", draft)).toBe("Renew membership next week");
  });
});

describe("qualified file targets", () => {
  const files: FolderCard = { ...garden, id: "batch-id", kind: "none", aliases: ["batch"] };
  const folders = [files, garden];
  it("binds quoted paths to the registered owner", () => {
    expect(qualifiedFileScope("Compare `BATCH:/a` and `batch:/b`", folders)).toEqual(files);
  });
  it("keeps vault, ambiguous, and unregistered targets out of the file shortcut", () => {
    for (const request of ["garden:/doc", "Copy garden:/doc to batch:/doc", "unregistered:/batch/file", "my-batch:/a"]) {
      expect(qualifiedFileScope(request, folders)).toBeUndefined();
    }
  });
});

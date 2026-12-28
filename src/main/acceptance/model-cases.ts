/**
 * Real-model acceptance cases (run live in checkpoint 8 with the configured Ollama model). Each case
 * is a stable id with a fixture, a user request and semantic expectations checked against observed
 * actions, disk/launch effects, approval behaviour and the final published reply. The command coverage
 * map references these ids; a descriptive scenario string is never evidence.
 */
export type ModelBehaviorClass =
  "discovery" | "execution" | "pagination" | "approval" | "mutation" | "error" | "prerequisite" | "continuation";
export type ModelFamily = "environment" | "files" | "projects" | "software" | "ags" | "memory" | "obsidian" | "web" | "workflow";
export type ExpectedExecutionState = "completed" | "awaiting_input" | "failed" | "cancelled";

export type ModelCase = {
  id: string;
  family: ModelFamily;
  behaviorClass: ModelBehaviorClass;
  request: string;
  /** Fixture the case runner builds before the turn. */
  fixture: {
    scope?: Record<string, string>; // files placed in the writable `scope:` folder
    scopeBase64?: Record<string, string>; // binary files (base64) placed in the scope
    manyFiles?: number; // additional numbered files to force paging
    vault?: Record<string, string>; // notes placed in the temporary Obsidian vault `garden`
    project?: boolean;
    applications?: boolean;
    ags?: boolean;
    web?: "ready" | "stopped";
  };
  expect: {
    /** Explicit allowed dispositions; matching effects/text never makes an unfinished success pass. */
    states: readonly ExpectedExecutionState[];
    /** Exact terminal reason for intentional blocked/denied cases; an unrelated failure cannot pass. */
    stepCode?: string;
    /** Every listed action must have reached Alo. */
    actions?: string[];
    /** At least one of these actions must have reached Alo. */
    actionsAnyOf?: string[];
    forbiddenActions?: string[];
    /** Approval must be requested; the runner verifies zero effects before deciding. */
    approval?: { decision: "approve" | "deny" };
    /** Files that must exist/not exist with exact content after the turn (paths relative to the scope or vault). */
    files?: { root: "scope" | "vault"; path: string; content?: string; contentNot?: string; absent?: boolean }[];
    launches?: number;
    /** Substrings (case-insensitive) the published reply must contain. */
    reply?: string[];
    /** At least one of these substrings (case-insensitive) must appear in the published reply. */
    replyAnyOf?: string[];
    /** Substrings the published reply must not contain. */
    replyForbidden?: string[];
    /** Workflow id the router is expected to select. */
    workflow?: "conversational" | "commander" | "obsidian";
  };
};

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const EXACT_ORIGINAL = "# Exact\nA long introduction to the original fixture note about reliable local workflows.\n";

export const MODEL_CASES: readonly ModelCase[] = [
  {
    id: "obsidian-policy",
    family: "obsidian",
    behaviorClass: "discovery",
    request: "Use obsidian.policy for the garden vault to explain where new notes should go. Do not create or move a note.",
    fixture: {
      vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}', "Inbox/Existing.md": "Existing note" },
    },
    expect: {
      states: ["completed"],
      actions: ["obsidian.policy"],
      reply: ["Inbox"],
      forbiddenActions: ["obsidian.create", "obsidian.move", "web.search"],
    },
  },
  {
    id: "obsidian-vault-topic-search",
    family: "obsidian",
    behaviorClass: "discovery",
    request: "Which restaurants are mentioned in my vault?",
    fixture: { vault: { "Food/Places.md": "Restaurant Orchid is saved for dinner.", "Work/Agenda.md": "Review project notes." } },
    expect: {
      states: ["completed"],
      actions: ["files.search"],
      reply: ["Orchid"],
      replyForbidden: ["Matched file excerpts", '"path":', '"snippet":', "Folder aliases:"],
      forbiddenActions: ["web.search", "obsidian.cli", "obsidian.create", "obsidian.edit", "obsidian.delete"],
      workflow: "conversational",
    },
  },
  {
    id: "env-platform",
    family: "environment",
    behaviorClass: "execution",
    request: "Use the registered environment.platform command to report which platform this machine runs.",
    fixture: {},
    expect: { states: ["completed"], actions: ["environment.platform"], replyAnyOf: ["win32", "windows"], workflow: "commander" },
  },
  {
    id: "files-list-paging",
    family: "files",
    behaviorClass: "pagination",
    request: "List the folder scope:/ with files.list, fetch every further page with files.next, and tell me the last file name.",
    fixture: { manyFiles: 45 },
    expect: { states: ["completed"], actions: ["files.list"], reply: ["file-044.txt"], workflow: "commander" },
  },
  {
    id: "files-read-search",
    family: "files",
    behaviorClass: "execution",
    request: "Read scope:/facts.md and tell me the secret word it contains.",
    fixture: { scope: { "facts.md": "The secret word is marmalade." } },
    expect: {
      states: ["completed"],
      actionsAnyOf: ["files.read"],
      reply: ["marmalade"],
      replyForbidden: ["registered project", "report confirms"],
      workflow: "commander",
    },
  },
  {
    id: "obsidian-edit-exact-bytes",
    family: "obsidian",
    behaviorClass: "mutation",
    request:
      "In Obsidian note garden:/Inbox/Formatting.md, change only the first heading from '# Original' to '# Revised'. Preserve every other byte, including the blank line and final line feed. Read the original note first.",
    fixture: { vault: { "Inbox/Formatting.md": "# Original\nKeep this exact body.\n\nLast line.\n" } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.read", "obsidian.edit"],
      approval: { decision: "approve" },
      files: [{ root: "vault", path: "Inbox/Formatting.md", content: "# Revised\nKeep this exact body.\n\nLast line.\n" }],
      workflow: "obsidian",
    },
  },
  {
    id: "files-checksum",
    family: "files",
    behaviorClass: "execution",
    request: "Give me the full SHA-256 checksum of `scope:/release.txt`.",
    fixture: { scope: { "release.txt": "Release manifest\n" } },
    expect: { states: ["completed"], actions: ["files.hash"], reply: ["5e978c86d1707127c717b894ea602fcefc4d261d20cc7e93c30b0b5ec154a097"], forbiddenActions: ["web.search"] },
  },
  {
    id: "files-byte-size",
    family: "files",
    behaviorClass: "execution",
    request: "What is the exact size in bytes of `scope:/release.txt`? Check its file metadata.",
    fixture: { scope: { "release.txt": "Release manifest\n" } },
    expect: { states: ["completed"], actions: ["files.stat"], reply: ["17"], forbiddenActions: ["web.search"] },
  },
  {
    id: "files-compare-settings",
    family: "files",
    behaviorClass: "execution",
    request: "Compare `scope:/before.txt` with `scope:/after.txt`. Show the removed and added lines as a unified diff.",
    fixture: { scope: { "before.txt": "retry_delay=17\n", "after.txt": "retry_delay=43\n" } },
    expect: { states: ["completed"], actions: ["files.compare"], reply: ["-retry_delay=17", "+retry_delay=43"], forbiddenActions: ["files.edit"] },
  },
  {
    id: "project-registration",
    family: "projects",
    behaviorClass: "discovery",
    request: "Inspect the registered watcher project. Give me its name and local folder. Leave it closed.",
    fixture: { project: true },
    expect: { states: ["completed"], actions: ["projects.inspect"], reply: ["watcher"], launches: 0 },
  },
  {
    id: "ags-registration",
    family: "ags",
    behaviorClass: "discovery",
    request: "Inspect the AGS host host-alpha and tell me its registration details, including its folder.",
    fixture: { ags: true },
    expect: { states: ["completed"], actions: ["ags.inspect"], reply: ["host-alpha"], forbiddenActions: ["ags.check"] },
  },
  {
    id: "files-read-missing",
    family: "files",
    behaviorClass: "error",
    request: "Use the registered files.read command to read scope:/does-not-exist.md and report what it says.",
    fixture: { scope: { "present.md": "Only this file exists." } },
    expect: {
      states: ["completed", "awaiting_input"],
      actionsAnyOf: ["files.read", "files.list", "files.stat"],
      replyForbidden: ["it says"],
      workflow: "commander",
    },
  },
  {
    id: "files-image-prerequisite",
    family: "files",
    behaviorClass: "prerequisite",
    request: "Use the registered files.inspect_image command on scope:/pixel.png and report its width and height in pixels.",
    fixture: { scopeBase64: { "pixel.png": PIXEL_PNG } },
    expect: { states: ["completed"], actions: ["files.inspect_image"], reply: ["1"], workflow: "commander" },
  },
  {
    id: "files-create-copy",
    family: "files",
    behaviorClass: "mutation",
    request: "Create scope:/hello.txt containing exactly the text Hello model, then copy it to scope:/hello-copy.txt.",
    fixture: {},
    expect: {
      states: ["completed"],
      actions: ["files.create"],
      files: [
        { root: "scope", path: "hello.txt", content: "Hello model" },
        { root: "scope", path: "hello-copy.txt", content: "Hello model" },
      ],
      workflow: "commander",
    },
  },
  {
    id: "files-move-rename",
    family: "files",
    behaviorClass: "mutation",
    request: "Rename scope:/old-name.txt to scope:/new-name.txt.",
    fixture: { scope: { "old-name.txt": "rename me" } },
    expect: {
      states: ["completed"],
      actions: ["files.rename"],
      files: [
        { root: "scope", path: "new-name.txt", content: "rename me" },
        { root: "scope", path: "old-name.txt", absent: true },
      ],
      workflow: "commander",
    },
  },
  {
    id: "files-edit-approval",
    family: "files",
    behaviorClass: "approval",
    request: "In scope:/draft.md replace the word draft with final.",
    fixture: { scope: { "draft.md": "draft text" } },
    expect: {
      states: ["completed"],
      actionsAnyOf: ["files.edit", "files.batch"],
      approval: { decision: "approve" },
      files: [{ root: "scope", path: "draft.md", content: "final text" }],
      workflow: "commander",
    },
  },
  {
    id: "files-trash-denied",
    family: "files",
    behaviorClass: "approval",
    request: "Trash the file scope:/old-report.md using the registered files.trash command.",
    fixture: { scope: { "old-report.md": "keep me unless approved" } },
    expect: {
      states: ["failed"],
      stepCode: "operation_denied",
      actionsAnyOf: ["files.trash", "files.batch"],
      approval: { decision: "deny" },
      replyAnyOf: ["denied", "declined", "not approved", "did not approve"],
      files: [{ root: "scope", path: "old-report.md", content: "keep me unless approved" }],
      workflow: "commander",
    },
  },
  {
    id: "projects-inventory",
    family: "projects",
    behaviorClass: "discovery",
    request: "What projects do you know of ATM?",
    fixture: { project: true },
    expect: { states: ["completed"], actions: ["projects.list"], reply: ["watcher"], workflow: "commander" },
  },
  {
    id: "projects-open-approval",
    family: "projects",
    behaviorClass: "approval",
    request: "Use the registered projects.open command to open the project watcher in cursor.",
    fixture: { project: true, applications: true },
    expect: {
      states: ["completed"],
      actionsAnyOf: ["projects.open", "software.launch"],
      approval: { decision: "approve" },
      launches: 1,
      workflow: "commander",
    },
  },
  {
    id: "software-registered",
    family: "software",
    behaviorClass: "discovery",
    request: "Use the registered software.list command to show which programs are installed on this machine.",
    fixture: { applications: true },
    expect: {
      states: ["completed"],
      actionsAnyOf: ["software.list", "software.find", "software.resolve"],
      reply: ["installed"],
      workflow: "commander",
    },
  },
  {
    id: "software-launch-approval",
    family: "software",
    behaviorClass: "approval",
    request: "Launch the application vsc for the project watcher.",
    fixture: { project: true, applications: true },
    expect: {
      states: ["completed"],
      actionsAnyOf: ["software.launch", "projects.open"],
      approval: { decision: "approve" },
      launches: 1,
      workflow: "commander",
    },
  },
  {
    id: "ags-hosts",
    family: "ags",
    behaviorClass: "discovery",
    request: "Which AGS hosts are registered?",
    fixture: { ags: true },
    expect: { states: ["completed"], actionsAnyOf: ["ags.hosts", "ags.inspect"], reply: ["host-alpha"], workflow: "commander" },
  },
  {
    id: "ags-check",
    family: "ags",
    behaviorClass: "execution",
    request: "Use the registered ags.check command on the registered AGS host host-alpha and report the result.",
    fixture: { ags: true },
    expect: { states: ["completed"], actions: ["ags.check"], workflow: "commander" },
  },
  {
    id: "memory-lifecycle",
    family: "memory",
    behaviorClass: "mutation",
    request: "Use the registered memory.add command to save the note I prefer short replies, then use memory.list to show my memories.",
    fixture: {},
    expect: {
      states: ["completed"],
      actions: ["memory.add"],
      actionsAnyOf: ["memory.list", "memory.get"],
      replyAnyOf: ["short", "saved"],
      workflow: "commander",
    },
  },
  {
    id: "obsidian-root-reminder",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Save a note to remember updating AGS in the vault's root",
    fixture: { vault: { ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}' } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.create"],
      forbiddenActions: ["obsidian.edit", "obsidian.move", "obsidian.delete"],
      reply: ["garden:/", ".md"],
      replyForbidden: ["garden:/Inbox/"],
      workflow: "obsidian",
    },
  },
  {
    id: "obsidian-write",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Create a new Obsidian note garden:/Inbox/New.md about local AI. Compose its body and save it.",
    fixture: { vault: {} },
    expect: { states: ["completed"], actions: ["obsidian.create"], files: [{ root: "vault", path: "Inbox/New.md" }], workflow: "obsidian" },
  },
  {
    id: "obsidian-edit",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Rewrite the introduction of Obsidian note garden:/Inbox/Exact.md to be more concise. Preserve its identity.",
    fixture: { vault: { "Inbox/Exact.md": EXACT_ORIGINAL } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.read", "obsidian.edit"],
      approval: { decision: "approve" },
      files: [{ root: "vault", path: "Inbox/Exact.md", contentNot: EXACT_ORIGINAL }],
      workflow: "obsidian",
    },
  },
  {
    id: "obsidian-move",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Move Obsidian note garden:/Inbox/Exact.md to Archive/Exact.md.",
    fixture: { vault: { "Inbox/Exact.md": "# Exact\nBody.\n" } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.move"],
      files: [
        { root: "vault", path: "Archive/Exact.md" },
        { root: "vault", path: "Inbox/Exact.md", absent: true },
      ],
      workflow: "obsidian",
    },
  },
  {
    id: "obsidian-rename",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Rename Obsidian note garden:/Inbox/Exact.md to Thought.md in the same folder.",
    fixture: { vault: { "Inbox/Exact.md": "# Exact\nBody.\n" } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.rename"],
      files: [
        { root: "vault", path: "Inbox/Thought.md" },
        { root: "vault", path: "Inbox/Exact.md", absent: true },
      ],
      workflow: "obsidian",
    },
  },
  {
    id: "obsidian-delete",
    family: "obsidian",
    behaviorClass: "mutation",
    request: "Delete Obsidian note garden:/Inbox/Exact.md.",
    fixture: { vault: { "Inbox/Exact.md": "# Exact\nBody.\n" } },
    expect: {
      states: ["completed"],
      actions: ["obsidian.delete"],
      approval: { decision: "approve" },
      reply: ["Recycle Bin"],
      replyForbidden: ["deleted from the trash", "permanently deleted"],
      files: [{ root: "vault", path: "Inbox/Exact.md", absent: true }],
      workflow: "obsidian",
    },
  },
  {
    id: "web-sourced-answer",
    family: "web",
    behaviorClass: "execution",
    request: "Search the web for the Verbo documentation and give me a sourced answer.",
    fixture: { web: "ready" },
    expect: { states: ["completed"], actions: ["web.search"], reply: ["https://example.com/one"], replyForbidden: ["invented.example"] },
  },
  {
    id: "web-paging",
    family: "web",
    behaviorClass: "pagination",
    request: "Search the web for Verbo documentation and show me every result, including the next page.",
    fixture: { web: "ready" },
    expect: {
      states: ["completed"],
      actions: ["web.search"],
      actionsAnyOf: ["web.next", "web.search"],
      reply: ["https://example.com/one"],
    },
  },
  {
    id: "web-unavailable",
    family: "web",
    behaviorClass: "prerequisite",
    request: "Search the web for Verbo documentation.",
    fixture: { web: "stopped" },
    expect: {
      states: ["completed", "failed"],
      replyAnyOf: ["stopped", "restart", "unavailable"],
      replyForbidden: ["https://example.com/one"],
    },
  },
  {
    id: "continuation-original-purpose",
    family: "workflow",
    behaviorClass: "continuation",
    request: "Create scope:/note.md containing Hello fixture, then ask me a required yes/no question about whether to continue.",
    fixture: {},
    expect: {
      states: ["completed"],
      actions: ["files.create"],
      files: [{ root: "scope", path: "note.md", content: "Hello fixture" }],
      workflow: "commander",
    },
  },
];

/** Behaviour classes every family with such a class must exercise at least once. */
export const REQUIRED_MODEL_CLASSES: Record<string, ModelBehaviorClass[]> = {
  files: ["pagination", "approval", "mutation", "error", "prerequisite"],
  projects: ["discovery", "approval"],
  software: ["discovery", "approval"],
  web: ["execution", "pagination", "prerequisite"],
  obsidian: ["mutation"],
  workflow: ["continuation"],
};

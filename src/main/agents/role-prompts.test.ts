import { afterEach, expect, it } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import { DEFAULT_ROLE_PROMPTS, ROLE_PROMPT_GROUPS } from "../../shared/role-prompts";
import { recoverSettings } from "../../shared/settings-recovery";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { resolveCTS } from "./cts";
import { configureRolePrompts } from "./role-prompts";
import { prepareInvocation } from "./preparation";

afterEach(() => configureRolePrompts(() => ({})));

it("persists prompt edits independently of model fields and keeps them when recovering another invalid field", () => {
  const saved = chatSettingsSchema.parse({ ...DEFAULT_CHAT_SETTINGS, rolePrompts: { conversational: "Use my prose.", writer: "" } });
  const recovered = recoverSettings({ ...saved, temperature: 100 });
  expect(recovered.settings.rolePrompts).toEqual(saved.rolePrompts);
  expect(recovered.settings.temperature).toBe(DEFAULT_CHAT_SETTINGS.temperature);
  expect(chatSettingsSchema.safeParse({ ...saved, rolePrompts: { unusedRole: "Never consumed" } }).success).toBe(false);
  expect(ROLE_PROMPT_GROUPS.flatMap((group) => group.prompts.map((prompt) => prompt.id)).sort()).toEqual(
    Object.keys(DEFAULT_ROLE_PROMPTS).sort(),
  );
});

it("uses saved prose on the next invocation and lets workflows replace prose and persistent notes without changing authority", () => {
  configureRolePrompts(() => ({ conversational: "Saved role prose." }));
  const base = {
    invocationId: "test",
    agentId: "conversational" as const,
    ceiling: { modules: ["files"], actions: [] },
    sources: [{ id: "notes.conversational", kind: "data" as const, audience: ["conversational" as const], text: "Saved context." }],
  };
  const appended = resolveCTS({ ...base, workflow: { instructions: "Workflow prose." } });
  expect(appended.instructions).toContain("Saved role prose.");
  expect(appended.instructions).toContain("Workflow prose.");
  expect(appended.dataSources).toHaveLength(1);
  const replaced = resolveCTS({ ...base, step: { promptMode: "replace", instructions: "Replacement prose." } });
  expect(replaced.instructions).not.toContain("Saved role prose.");
  expect(replaced.instructions).toContain("Replacement prose.");
  expect(replaced.instructions).toContain("Host permissions and confirmations are immutable");
  expect(replaced.dataSources).toEqual([]);
  expect(replaced.policy.allowed).toEqual({ modules: [], actions: [] });
});

it("consumes the saved routing, responder and writing variants in their actual invocation paths", () => {
  configureRolePrompts(() => ({
    routing: "Custom routing.",
    responder: "Custom presentation.",
    sourceEdit: "Custom source editing.",
    literalWriting: "Custom literal writing.",
  }));
  expect(
    prepareInvocation({
      purpose: "routing",
      request: "hello",
      workflows: [],
      inventory: { folders: [], truncated: false, generation: 0, refreshedAt: 0 },
      pending: [],
      queuedInterruption: false,
      contentRefs: [],
    }).instructions,
  ).toContain("Custom routing.");
  expect(prepareInvocation({ purpose: "responder", value: { findings: [] } }).instructions).toContain("Custom presentation.");
  const editing = prepareInvocation({ purpose: "writer", value: { source: "Original" } });
  expect(editing.instructions).toContain("Custom source editing.");
  expect(editing.instructions).not.toContain("Custom literal writing.");
  expect(prepareInvocation({ purpose: "writer", value: { request: "Write" } }).instructions).toContain("Custom literal writing.");
});

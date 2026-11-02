import { describe, expect, it } from "vitest";
import { DEFAULT_CHAT_SETTINGS, inferenceRoles } from "../../shared/config";
import { chatSettingsSchema } from "../../shared/storage-ipc";
import { recoverSettings } from "../../shared/settings-recovery";
import { resolveModelProfile } from "./profiles";

describe("persisted inference roles", () => {
  it("round-trips independent settings and extends profiles without extending a switch", () => {
    const roles = inferenceRoles(DEFAULT_CHAT_SETTINGS);
    roles.commander = { ...roles.commander!, think: true, temperature: 0.6, numCtx: 16384 };
    roles.research = { label: "Research", agentId: "conversational", think: false, temperature: 0.2, numCtx: 4096 };
    const settings = chatSettingsSchema.parse(JSON.parse(JSON.stringify({ ...DEFAULT_CHAT_SETTINGS, roles })));
    expect(resolveModelProfile("commander", settings).settings).toMatchObject({ think: true, temperature: 0.6, numCtx: 16384 });
    expect(resolveModelProfile("decision", settings).settings).toMatchObject({ think: false, temperature: 0, numCtx: 8192 });
    expect(resolveModelProfile("research", settings).profile.agentId).toBe("conversational");
    expect(resolveModelProfile("research", settings).settings.numCtx).toBe(4096);
  });

  it("retains legacy behavior, rejects invalid settings and cannot change built-in authority", () => {
    expect(resolveModelProfile("conversational", DEFAULT_CHAT_SETTINGS).settings.think).toBe(true);
    expect(resolveModelProfile("commander", DEFAULT_CHAT_SETTINGS).settings.think).toBe(false);
    expect(() => resolveModelProfile("constructor", DEFAULT_CHAT_SETTINGS)).toThrow("Unknown model profile");
    const role = inferenceRoles(DEFAULT_CHAT_SETTINGS).commander!;
    expect(chatSettingsSchema.safeParse({ ...DEFAULT_CHAT_SETTINGS, roles: { commander: { ...role, numCtx: 0 } } }).success).toBe(false);
    expect(() => resolveModelProfile("decision", { ...DEFAULT_CHAT_SETTINGS, roles: { decision: role } })).toThrow("agent identity");
  });

  it("recovers a valid role when another saved field or role is corrupt", () => {
    const role = inferenceRoles(DEFAULT_CHAT_SETTINGS).commander!;
    const recovered = recoverSettings({ ...DEFAULT_CHAT_SETTINGS, numCtx: -1, roles: { commander: role, broken: { think: "yes" } } });
    expect(recovered.settings.roles).toEqual({ commander: role });
    expect(recovered.issues.some((issue) => issue.includes("broken"))).toBe(true);
  });
});

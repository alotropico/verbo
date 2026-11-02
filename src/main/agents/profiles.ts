import { DEFAULT_CHAT_SETTINGS, inferenceRoles, type ChatSettings } from "../../shared/config";
import type { AgentId } from "../../shared/workflows";
import { COMMANDER_INSTRUCTIONS } from "./text/commander";
import { RESPONSE_STYLE_INSTRUCTIONS } from "./text/response-style";
import type { CapabilityGrant } from "./policy";

import { IMMUTABLE_AGENT_INSTRUCTIONS } from "./text/immutable";
export { IMMUTABLE_AGENT_INSTRUCTIONS };
export type AgentProfile = {
  id: AgentId;
  instructions: string;
  contextSources: string[];
  grants: CapabilityGrant;
  tools: boolean;
};
const noGrants: CapabilityGrant = { modules: [], actions: [] };
export const AGENT_PROFILES: Record<AgentId, AgentProfile> = {
  decision: {
    id: "decision",
    instructions:
      "Return only the constrained JSON decision requested. Select a listed value or clarify/cannot_classify. You cannot execute actions.",
    contextSources: ["routing", "notes.decision"],
    grants: noGrants,
    tools: false,
  },
  conversational: {
    id: "conversational",
    instructions: `Respond naturally to the user using the supplied conversation. ${RESPONSE_STYLE_INSTRUCTIONS} You have no external tools; do not claim to have read, saved or modified external resources.`,
    contextSources: ["dialogue", "attachments", "notes.conversational"],
    grants: noGrants,
    tools: false,
  },
  writer: {
    id: "writer",
    instructions:
      "Compose or revise the requested content using the supplied sources. Preserve supplied identity/revision as data. Do not invent taxonomy, paths, permissions or completed effects. Return the requested output contract only.",
    contextSources: ["notes.writer"],
    grants: noGrants,
    tools: false,
  },
  commander: {
    id: "commander",
    instructions: COMMANDER_INSTRUCTIONS,
    contextSources: ["notes.commander"],
    grants: {
      modules: ["environment", "files", "projects", "software", "ags", "memory", "web"],
      actions: [],
    },
    tools: true,
  },
};

export type ModelProfile = {
  id: string;
  agentId: AgentId;
  settings: Partial<Pick<ChatSettings, "think" | "temperature" | "numCtx">>;
  timeoutMs: number;
};
/** Independently tunable profiles; portable workflow definitions contain only these IDs. */
const PROFILE_TIMEOUTS: Record<string, number> = { decision: 60_000, responder: 45_000 };
export const MODEL_PROFILES: Record<string, ModelProfile> = Object.fromEntries(
  Object.entries(inferenceRoles(DEFAULT_CHAT_SETTINGS)).map(([id, role]) => [
    id,
    {
      id,
      agentId: role.agentId,
      settings: { think: role.think, temperature: role.temperature, numCtx: role.numCtx },
      timeoutMs: PROFILE_TIMEOUTS[id] ?? 120_000,
    },
  ]),
);
export function resolveModelProfile(id: string, configured: ChatSettings): { profile: ModelProfile; settings: ChatSettings } {
  const roles = inferenceRoles(configured);
  if (!Object.hasOwn(roles, id)) throw new Error(`Unknown model profile: ${id}`);
  const role = roles[id]!;
  const builtin = Object.hasOwn(MODEL_PROFILES, id) ? MODEL_PROFILES[id] : undefined;
  if (builtin && builtin.agentId !== role.agentId) throw new Error(`Role ${id} cannot change its agent identity`);
  const settings = { think: role.think, temperature: role.temperature, numCtx: role.numCtx };
  const profile: ModelProfile = {
    id,
    agentId: role.agentId,
    settings,
    timeoutMs: builtin?.timeoutMs ?? MODEL_PROFILES[role.agentId]!.timeoutMs,
  };
  return { profile, settings: { ...configured, ...settings } };
}

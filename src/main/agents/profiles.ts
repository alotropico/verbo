import type { ChatSettings } from "../../shared/config";
import type { AgentId } from "../../shared/workflows";
import { COMMANDER_INSTRUCTIONS } from "./text/commander";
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
    instructions:
      "Respond naturally to the user using the supplied conversation. You have no external tools; do not claim to have read, saved or modified external resources.",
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
export const MODEL_PROFILES: Record<string, ModelProfile> = {
  decision: {
    id: "decision",
    agentId: "decision",
    settings: { think: false, temperature: 0 },
    timeoutMs: 60_000,
  },
  conversational: {
    id: "conversational",
    agentId: "conversational",
    settings: {},
    timeoutMs: 120_000,
  },
  writer: {
    id: "writer",
    agentId: "writer",
    settings: { think: false, temperature: 0.35 },
    timeoutMs: 120_000,
  },
  commander: {
    id: "commander",
    agentId: "commander",
    settings: { think: false, temperature: 0.1 },
    timeoutMs: 120_000,
  },
  /** Tool-free synthesis from verified findings: the evidence is already gathered, so no reasoning pass is needed. */
  synthesis: {
    id: "synthesis",
    agentId: "conversational",
    settings: { think: false },
    timeoutMs: 120_000,
  },
  responder: {
    id: "responder",
    agentId: "writer",
    settings: { think: false, temperature: 0.1 },
    timeoutMs: 45_000,
  },
};
export function resolveModelProfile(id: string, configured: ChatSettings): { profile: ModelProfile; settings: ChatSettings } {
  const profile = MODEL_PROFILES[id];
  if (!profile) throw new Error(`Unknown model profile: ${id}`);
  return { profile, settings: { ...configured, ...profile.settings } };
}

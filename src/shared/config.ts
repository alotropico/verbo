import { DEFAULT_MODEL } from "./models";
export { ALTERNATE_MODEL, DEFAULT_MODEL } from "./models";

export const OLLAMA_BASE_URL = "http://127.0.0.1:11434";

export type ChatSettings = {
  model: string;
  think: boolean;
  temperature: number;
  numCtx: number;
  keepAlive: string;
  solCoding?: boolean;
  grokFallback?: boolean;
  generateChatImages?: boolean;
  /** Persisted, extensible inference roles. Agent authority is validated separately by the runtime. */
  roles?: Record<string, InferenceRole>;
  rolePrompts?: import("./role-prompts").RolePrompts;
};

export type InferenceRole = {
  label: string;
  agentId: "decision" | "conversational" | "writer" | "commander";
  think: boolean;
  temperature: number;
  numCtx: number;
};

/** Materialize legacy settings once; subsequent edits are independent for every role. */
export function inferenceRoles(settings: ChatSettings): Record<string, InferenceRole> {
  const role = (label: string, agentId: InferenceRole["agentId"], think: boolean, temperature: number): InferenceRole => ({
    label,
    agentId,
    think,
    temperature,
    numCtx: settings.numCtx,
  });
  return {
    decision: role("Decision", "decision", false, 0),
    conversational: role("Conversation", "conversational", settings.think, settings.temperature),
    writer: role("Writer", "writer", false, 0.35),
    commander: role("Commander", "commander", false, 0.1),
    synthesis: role("Synthesis", "conversational", false, settings.temperature),
    responder: role("Responder", "writer", false, 0.1),
    ...settings.roles,
  };
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  model: DEFAULT_MODEL,
  think: true,
  temperature: 0.4,
  numCtx: 8192,
  keepAlive: "5m",
};

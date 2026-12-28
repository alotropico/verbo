// Model identifiers are the exact values sent to providers. The renderer
// imports this data directly without importing any provider implementation.
export const DEFAULT_MODEL = "qwen3.5:4b-q4_K_M";
export const ALTERNATE_MODEL = "qwen3.5-4b-32k:latest";

const families = { grok: "Grok", sol: "Sol" } as const;

export const FALLBACK_MODEL = {
  id: "grok-4.7",
  family: families.grok,
  effort: "low",
  subscription: "Grok CLI",
  maxCalls: 3,
} as const;

export const CODING_MODEL = {
  id: "gpt-6.2-sol",
  family: families.sol,
  effort: "high",
  subscription: "ChatGPT",
} as const;

// Old diagnostics predate explicit family metadata. Keep these mappings
// independent of today's role assignments so old chats retain their labels.
export const LEGACY_MODEL_LABELS = {
  solPattern: "gpt-*-sol",
  solFamily: families.sol,
  grokFamily: families.grok,
} as const;

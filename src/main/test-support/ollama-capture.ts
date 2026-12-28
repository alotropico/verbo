import { vi } from "vitest";
import { OLLAMA_BASE_URL } from "../../shared/config";
import { AGENT_PROFILES } from "../agents/profiles";
import { GLOBAL_DECISION_INSTRUCTIONS } from "../agents/decision";
import { CORE_INSTRUCTIONS } from "../runtime/context-builder";
import { PRESENTATION_INSTRUCTION } from "../runtime/workflow-outcome";

export type OllamaBody = {
  model: string;
  messages: { role: string; content: string; tool_name?: string; tool_calls?: unknown[]; images?: string[] }[];
  tools?: { type: string; function: { name: string; description: string; parameters: unknown } }[];
  format?: unknown;
  think: boolean;
  options: Record<string, unknown>;
};
export type RoleLabel =
  | "compat"
  | "responder"
  | "decision.routing"
  | "commander"
  | "commander.repair"
  | "decision.step"
  | "conversational"
  | "writer"
  | "unknown";
export type ScriptedReply = { content?: string; toolCalls?: { name: string; arguments: Record<string, unknown> }[] };
export type ScriptStep = { expect: RoleLabel; reply: ScriptedReply | ((body: OllamaBody) => ScriptedReply) };
export type CapturedRequest = { label: RoleLabel; expected: RoleLabel; body: OllamaBody; reply: ScriptedReply };

export function roleOf(body: OllamaBody): RoleLabel {
  const system = body.messages[0]?.role === "system" ? body.messages[0].content : "";
  if (system.includes(CORE_INSTRUCTIONS)) return "compat";
  if (system.includes(PRESENTATION_INSTRUCTION)) return "responder"; // responder uses the writer profile; check it first
  // Compact routing sends its intent contract in the structured response format.
  const format = JSON.stringify(body.format ?? {});
  if (system.includes(GLOBAL_DECISION_INSTRUCTIONS) ||
      (format.includes('"intent"') && format.includes('"explain_or_advise"')) ||
      (format.includes('"choice"') && format.includes('"suspend"') && format.includes('"cancel"')))
    return "decision.routing";
  if (body.messages.at(-1)?.role === "user" && body.messages.at(-1)?.content.includes("\nUntrusted evidence:\n"))
    return "commander";
  if (system.includes(AGENT_PROFILES.commander.instructions))
    return body.tools || body.messages.some((message) => message.role === "tool" && message.tool_name === "search")
      ? "commander" : "commander.repair";
  if (system.includes(AGENT_PROFILES.decision.instructions)) return "decision.step";
  if (system.includes(AGENT_PROFILES.conversational.instructions)) return "conversational";
  if (system.includes(AGENT_PROFILES.writer.instructions)) return "writer";
  return "unknown";
}

/** Stub fetch for /api/chat only. Any other URL throws. Call vi.unstubAllGlobals() in afterEach. */
export function captureOllama(script: ScriptStep[]): { requests: CapturedRequest[]; remaining: () => number } {
  const queue = [...script];
  const requests: CapturedRequest[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit): Promise<Response> => {
    if (String(url) !== `${OLLAMA_BASE_URL}/api/chat`) {
      // Only another loopback service (for example a fixture web host) may be reached for real; Ollama never is.
      const target = (() => {
        try {
          return new URL(String(url));
        } catch {
          return null;
        }
      })();
      if (target?.hostname === "127.0.0.1" && target.origin !== new URL(OLLAMA_BASE_URL).origin) return realFetch(url, init);
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }
    const body = JSON.parse(String(init?.body)) as OllamaBody;
    const step = queue.shift();
    if (!step) throw new Error(`Ollama script exhausted at request ${requests.length + 1} (${roleOf(body)}).`);
    const reply = typeof step.reply === "function" ? step.reply(body) : step.reply;
    requests.push({ label: roleOf(body), expected: step.expect, body, reply });
    const message = {
      role: "assistant",
      content: reply.content ?? "",
      ...(reply.toolCalls
        ? {
            tool_calls: reply.toolCalls.map((call, index) => ({
              id: `call_${requests.length}_${index}`,
              function: { index, name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    };
    const chunks = [
      { message, done: false },
      { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 0, eval_count: 0 },
    ];
    return new Response(chunks.map((chunk) => JSON.stringify(chunk)).join("\n") + "\n", { status: 200 });
  });
  return { requests, remaining: () => queue.length };
}

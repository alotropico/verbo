import { estimateTokens } from "../../shared/token-estimate";
import { PERMANENT_OLLAMA_TOOLS } from "../runtime/ollama-wire";
import type { CapturedRequest } from "./ollama-capture";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createNormalizer(roots: string[]): (text: string) => string {
  const uuidMap = new Map<string, string>();
  let uuidCount = 0;

  // Prepare path patterns sorted longest first
  const cleanRoots = roots.map((r) => r.replace(/[/\\]+$/, "")).filter(Boolean);
  cleanRoots.sort((a, b) => b.length - a.length);

  return (input: string): string => {
    let text = input.replace(/\r\n/g, "\n");

    for (const root of cleanRoots) {
      const raw = root;
      const slash = root.replace(/\\/g, "/");
      const escaped = root.replace(/\\/g, "\\\\");

      // Replace escaped form first, then raw/slash
      text = text.replace(new RegExp(escapeRegExp(JSON.stringify(escaped).slice(1, -1)), "gi"), "<tmp>");
      text = text.replace(new RegExp(escapeRegExp(escaped), "gi"), "<tmp>");
      text = text.replace(new RegExp(escapeRegExp(raw), "gi"), "<tmp>");
      text = text.replace(new RegExp(escapeRegExp(slash), "gi"), "<tmp>");
      // A tool result's JSON detail can itself be serialized inside a wire message.
      // Match any JSON-escaping depth for separators of this exact known root only.
      const nestedPath = root.split(/[/\\]/u).map(escapeRegExp).join(String.raw`(?:\\+|/)`);
      text = text.replace(new RegExp(nestedPath, "gi"), "<tmp>");
    }

    // Project-snapshot versions are digests of volatile temp paths and generated ids; presence is kept, the digest is not.
    text = text.replace(/(\\*"sourceVersion\\*":\\*")[0-9a-f]{24}/g, "$1<digest>");

    // Replace UUIDs with <uuid-N> in order of first appearance
    text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (match) => {
      const lower = match.toLowerCase();
      if (!uuidMap.has(lower)) {
        uuidCount += 1;
        uuidMap.set(lower, `<uuid-${uuidCount}>`);
      }
      return uuidMap.get(lower)!;
    });

    // Replace ISO timestamps
    text = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>");

    return text;
  };
}

export function renderRequest(n: number, scenario: string, request: CapturedRequest, normalize: (text: string) => string): string {
  const { body, label, expected, reply } = request;
  const lines: string[] = [];

  const headingSuffix = label === expected ? "" : ` (expected ${expected})`;
  lines.push(`## ${n}. ${scenario} — ${label}${headingSuffix}`);
  lines.push("");

  const toolsSummary = body.tools?.length ? body.tools.map((t) => t.function.name).join(", ") : "none";
  const formatEstTokens = body.format ? estimateTokens(JSON.stringify(body.format)) : "none";

  lines.push(`- model: ${body.model}`);
  lines.push(`- think: ${body.think}`);
  lines.push(`- options: ${JSON.stringify(body.options)}`);
  lines.push(`- tools: ${toolsSummary}`);
  lines.push(`- format est. tokens: ${formatEstTokens}`);
  lines.push("");

  if (body.format) {
    lines.push("```json");
    lines.push(JSON.stringify(body.format, null, 2));
    lines.push("```");
    lines.push("");
  }

  let totalMessageTokens = 0;
  body.messages.forEach((msg, idx) => {
    const calls = msg.tool_calls?.map((call) => {
      const tool = call as { id: string; function: { name: string; arguments: unknown } };
      return { id: tool.id, name: tool.function.name, arguments: tool.function.arguments };
    });
    const text = msg.role === "tool" ? [msg.tool_name, msg.content].join(" ") : msg.content + (calls?.length ? JSON.stringify(calls) : "");
    const estTokens = estimateTokens(text) + 4;
    totalMessageTokens += estTokens;
    const toolSuffix = msg.tool_name ? ` ${msg.tool_name}` : "";
    lines.push(`### message ${idx + 1} — ${msg.role}${toolSuffix}`);
    lines.push(`est. tokens: ${estTokens}`);
    lines.push("```text");
    lines.push(msg.content ?? "");
    lines.push("```");
    lines.push("");

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      lines.push("```json");
      lines.push(JSON.stringify(msg.tool_calls, null, 2));
      lines.push("```");
      lines.push("");
    }
  });

  lines.push("### Scripted reply");
  lines.push("```json");
  lines.push(JSON.stringify(reply, null, 2));
  lines.push("```");
  lines.push("");

  lines.push(`Total est. tokens (messages): ${totalMessageTokens}`);
  lines.push("");

  lines.push("### Exact wire body (normalized)");
  lines.push("```json");
  lines.push(JSON.stringify(body, null, 2));
  lines.push("```");
  lines.push("");

  return normalize(lines.join("\n"));
}

export function renderToolSchemas(): string {
  const lines: string[] = ["# Permanent Ollama Tool Schemas", ""];
  for (const tool of PERMANENT_OLLAMA_TOOLS) {
    const jsonStr = JSON.stringify(tool, null, 2);
    lines.push(`## ${tool.function.name}`);
    lines.push(`est. tokens (wire JSON): ${estimateTokens(JSON.stringify(tool))}`);
    lines.push("```json");
    lines.push(jsonStr);
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

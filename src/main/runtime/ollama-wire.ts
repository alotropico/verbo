import { PERMANENT_MODEL_TOOLS } from "../../shared/model-tools";
import type { ContextMessage } from "./context-builder";

export type OllamaWireMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_name?: string;
  images?: string[];
  tool_calls?: Array<{
    id: string;
    function: {
      index: number;
      name: string;
      arguments: unknown;
    };
  }>;
};

export type OllamaTool = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

const toolParameters: Record<
  (typeof PERMANENT_MODEL_TOOLS)[number],
  { description: string; parameters: Record<string, unknown> }
> = {
  "capabilities.search": {
    description:
      "Discover commands or search permitted local content, explicit source code, or public web leads. Command results suggest actions.invoke with known values and list missing arguments; examples are illustrative. Unqualified searches only inspect the catalog. Set target and scope for retrieval; never send private-scope questions to the web.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Command phrase or content search terms.",
        },
        target: { type: "string", enum: ["auto", "command", "note", "file", "project", "code", "web", "obsidian"] },
        scope: { type: "string", description: "Registered folder/vault alias; omit only when a unique/default scope resolves it." },
        operation: { type: "string", enum: ["find", "enumerate", "discover"] },
        profile: { type: "string", enum: ["documents", "rich-documents", "code", "data"] },
        entity: {
          type: "object",
          properties: { kind: { type: "string" }, role: { type: "string", enum: ["entity", "template", "schema", "document", "any"] } },
          additionalProperties: false,
        },
        args: { type: "object", description: "Known command arguments supplied by this request; never copy catalog example values." },
        hints: {
          type: "object", properties: { action: { type: "string" }, keywords: { type: "array", items: { type: "string" } } },
          additionalProperties: false,
        },
        cursor: { type: "string" },
      },
      required: ["query"],
    },
  },
  "capabilities.list": {
    description:
      "List registered command definitions in one category. Not a folder listing. Omit category to list root categories.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description:
            'Command category id, such as "files". Not a filesystem path.',
        },
      },
    },
  },
  "capabilities.describe": {
    description:
      "Ids in. Each entry: id, kind, approval, syntax, example, description, args. syntax forms are widest-target first. example is a valid invoke. Match one form. Quoted values are the only allowed values.",
    parameters: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" } },
      },
      required: ["ids"],
    },
  },
  "actions.invoke": {
    description:
      "Invoke one registered action. args must match one syntax form from search, list, or describe. Use the form that covers the whole target in this call.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        args: { type: "object" },
      },
      required: ["name"],
    },
  },
};

export const PERMANENT_OLLAMA_TOOLS = PERMANENT_MODEL_TOOLS.map((name) => ({
  type: "function" as const,
  function: {
    name,
    description: toolParameters[name].description,
    parameters: toolParameters[name].parameters,
  },
}));

export function toOllamaMessages(
  messages: readonly ContextMessage[],
): OllamaWireMessage[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_name: message.toolName,
        content: message.content,
      };
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content,
        tool_calls: message.toolCalls.map((call, index) => ({
          id: call.id,
          function: {
            index,
            name: call.name,
            arguments: call.arguments,
          },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

/** Attach capped image bytes to the latest user message. Ollama wants raw base64. */
export function withUserImages(
  messages: readonly OllamaWireMessage[],
  images: readonly string[],
): OllamaWireMessage[] {
  if (images.length === 0) return [...messages];
  let index = -1;
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === "user") {
      index = cursor;
      break;
    }
  }
  if (index < 0) return [...messages];
  const target = messages[index];
  if (!target) return [...messages];
  const next = [...messages];
  next[index] = { ...target, images: [...images] };
  return next;
}

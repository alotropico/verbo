import {
  conversationalWorkflowV1,
  conversationalWorkflowV2,
} from "./definitions/conversational";
import {
  commanderWorkflowV1,
  commanderWorkflowV2,
} from "./definitions/commander";
import { obsidianWorkflow } from "./definitions/obsidian";
import { validateWorkflow } from "./validate";
import { createSchemaRegistry, type SchemaRegistry } from "./schemas";
import type { WorkflowDefinition } from "./definition";
import { MODEL_PROFILES } from "../agents/profiles";

export function createWorkflowRegistry(
  definitions: WorkflowDefinition[] = [
    conversationalWorkflowV1,
    conversationalWorkflowV2,
    commanderWorkflowV1,
    commanderWorkflowV2,
    obsidianWorkflow,
  ],
  schemas: SchemaRegistry = createSchemaRegistry(),
): {
  get(id: string, version?: number): WorkflowDefinition;
  cards: () => {
    id: string;
    version: number;
    description: string;
    routing: string;
  }[];
  schemas: {
    get(id: string): import("zod").ZodType;
    has: (id: string) => boolean;
  };
} {
  const byKey = new Map<string, WorkflowDefinition>();
  for (const definition of definitions) {
    const key = `${definition.id}@${definition.version}`;
    if (byKey.has(key)) throw new Error(`Duplicate workflow version: ${key}`);
    byKey.set(key, definition);
  }
  const find = (id: string, version: number): WorkflowDefinition | undefined =>
    byKey.get(`${id}@${version}`);
  for (const definition of definitions)
    validateWorkflow(definition, {
      schemas,
      workflow: find,
      modelProfiles: Object.keys(MODEL_PROFILES),
    });
  return {
    get(id: string, version?: number): WorkflowDefinition {
      let targetVersion = version;
      if (targetVersion === undefined) {
        const matches = definitions.filter((d) => d.id === id);
        if (!matches.length) throw new Error("Workflow version is unavailable.");
        targetVersion = Math.max(...matches.map((d) => d.version));
      }
      const definition = find(id, targetVersion);
      if (!definition) throw new Error("Workflow version is unavailable.");
      return structuredClone(definition);
    },
    cards: () => {
      const latestById = new Map<string, WorkflowDefinition>();
      for (const d of definitions) {
        const existing = latestById.get(d.id);
        if (!existing || d.version > existing.version) {
          latestById.set(d.id, d);
        }
      }
      return Array.from(latestById.values()).map(
        ({ id, version, description, routing }) => ({
          id,
          version,
          description,
          routing,
        }),
      );
    },
    schemas,
  };
}

import { describe, expect, it } from "vitest";
import { createWorkflowRegistry } from "./registry";
import { interpretWorkflow } from "./interpreter";
import { resolveCTS } from "../agents/cts";
import { AGENT_PROFILES } from "../agents/profiles";

describe("versioned workflows (v1 and v2)", () => {
  it("resolves latest version by default and exact version when specified", () => {
    const registry = createWorkflowRegistry();

    // Latest lookups
    const convLatest = registry.get("conversational");
    expect(convLatest.version).toBe(2);
    expect(convLatest.steps.length).toBeGreaterThan(1);

    const cmdLatest = registry.get("commander");
    expect(cmdLatest.version).toBe(2);

    const obsLatest = registry.get("obsidian");
    expect(obsLatest.version).toBe(3);
    const oldSave = registry.get("obsidian", 1).steps.find((step) => step.id === "save-new");
    expect(oldSave?.type === "agent" && oldSave.capabilities?.actions).not.toContain("files.create");

    // Exact v1 lookups
    const convV1 = registry.get("conversational", 1);
    expect(convV1.version).toBe(1);
    expect(convV1.steps).toHaveLength(1);
    expect(convV1.steps[0].id).toBe("reply");

    const cmdV1 = registry.get("commander", 1);
    expect(cmdV1.version).toBe(1);
    const cmdV1Step = cmdV1.steps[0];
    if (cmdV1Step?.type === "agent") {
      expect(cmdV1Step.capabilities?.modules).not.toContain("web");
    }

    // Exact v2 lookups
    const convV2 = registry.get("conversational", 2);
    expect(convV2.version).toBe(2);

    const cmdV2 = registry.get("commander", 2);
    expect(cmdV2.version).toBe(2);
    const cmdV2Step = cmdV2.steps[0];
    if (cmdV2Step?.type === "agent") {
      expect(cmdV2Step.capabilities?.modules).toContain("web");
    }
  });

  it("cards expose only the single latest version per workflow ID", () => {
    const registry = createWorkflowRegistry();
    const cards = registry.cards();

    expect(cards).toHaveLength(3);
    const cardMap = new Map(cards.map((c) => [c.id, c]));

    expect(cardMap.get("conversational")?.version).toBe(2);
    expect(cardMap.get("commander")?.version).toBe(2);
    expect(cardMap.get("obsidian")?.version).toBe(3);
  });

  it("freezes v1 commander grants to prevent silent web acquisition", () => {
    const registry = createWorkflowRegistry();
    const cmdV1 = registry.get("commander", 1);
    const step = cmdV1.steps[0];
    if (step.type !== "agent") throw new Error("expected agent step");

    const ctsV1 = resolveCTS({
      invocationId: "inv-v1",
      agentId: "commander",
      capabilities: step.capabilities,
      ceiling: AGENT_PROFILES.commander.grants,
      sources: [],
    });

    expect(ctsV1.policy.allowed.modules).not.toContain("web");
    expect(ctsV1.policy.allowed.modules).toContain("files");
    expect(ctsV1.policy.allowed.modules).toContain("environment");

    // Whereas v2 commander explicitly allows web
    const cmdV2 = registry.get("commander", 2);
    const stepV2 = cmdV2.steps[0];
    if (stepV2.type !== "agent") throw new Error("expected agent step");

    const ctsV2 = resolveCTS({
      invocationId: "inv-v2",
      agentId: "commander",
      capabilities: stepV2.capabilities,
      ceiling: AGENT_PROFILES.commander.grants,
      sources: [],
    });

    expect(ctsV2.policy.allowed.modules).toContain("web");
  });

  it("executes conversational v2 direct branch", async () => {
    const registry = createWorkflowRegistry();
    const v2 = registry.get("conversational", 2);
    const executedSteps: string[] = [];

    const checkpoint = await interpretWorkflow({
      definition: v2,
      schemas: registry.schemas,
      parameters: { request: "Hello, how are you today?" },
      run: async (step) => {
        executedSteps.push(step.id);
        if (step.id === "assess") {
          return { status: "succeeded", output: { value: "direct" } };
        }
        if (step.id === "direct-reply") {
          return {
            status: "succeeded",
            output: { contentRef: "ref-direct-reply" },
          };
        }
        throw new Error(`Unexpected step in direct branch: ${step.id}`);
      },
      settle: () => undefined,
    });

    expect(executedSteps).toEqual(["assess", "direct-reply"]);
    expect(checkpoint.status).toBe("completed");
    expect((checkpoint.outputs["direct-reply"] as Record<string, unknown>)?.contentRef).toBe("ref-direct-reply");
    expect(checkpoint.outputs["local-lookup"]).toBeUndefined();
    expect(checkpoint.outputs["web-lookup"]).toBeUndefined();
  });

  it("allows vault discovery, content search and paging without admitting mutations or CLI passthrough", () => {
    const local = createWorkflowRegistry()
      .get("conversational", 2)
      .steps.find((step) => step.id === "local-lookup");
    if (local?.type !== "agent") throw new Error("expected local lookup");
    const { policy } = resolveCTS({
      invocationId: "vault-lookup",
      agentId: "commander",
      capabilities: local.capabilities,
      ceiling: { modules: ["files", "obsidian", "memory", "environment", "projects"], actions: [] },
      sources: [],
    });
    expect(policy.allowed.actions).toEqual(
      expect.arrayContaining(["files.scopes", "files.search", "files.next", "files.read", "obsidian.read"]),
    );
    expect(policy.allowed.modules).toEqual([]);
    expect(policy.allowed.actions).not.toEqual(expect.arrayContaining(["obsidian.cli"]));
    expect(policy.allowed.actions.some((action) => /\.(create|edit|move|rename|delete|trash)$/u.test(action))).toBe(false);
  });

  it("executes conversational v2 clarify branch", async () => {
    const registry = createWorkflowRegistry();
    const v2 = registry.get("conversational", 2);
    const executedSteps: string[] = [];

    const checkpoint = await interpretWorkflow({
      definition: v2,
      schemas: registry.schemas,
      parameters: { request: "Tell me about it." },
      run: async (step) => {
        executedSteps.push(step.id);
        if (step.id === "assess") {
          return { status: "succeeded", output: { value: "clarify" } };
        }
        if (step.id === "clarify-reply") {
          return {
            status: "succeeded",
            output: { contentRef: "ref-clarify-reply" },
          };
        }
        throw new Error(`Unexpected step in clarify branch: ${step.id}`);
      },
      settle: () => undefined,
    });

    expect(executedSteps).toEqual(["assess", "clarify-reply"]);
    expect(checkpoint.status).toBe("completed");
    expect((checkpoint.outputs["clarify-reply"] as Record<string, unknown>)?.contentRef).toBe("ref-clarify-reply");
  });

  it("executes conversational v2 local branch", async () => {
    const registry = createWorkflowRegistry();
    const v2 = registry.get("conversational", 2);
    const executedSteps: string[] = [];

    const checkpoint = await interpretWorkflow({
      definition: v2,
      schemas: registry.schemas,
      parameters: { request: "What does src/main/index.ts do?" },
      run: async (step, bound) => {
        executedSteps.push(step.id);
        if (step.id === "assess") {
          return { status: "succeeded", output: { value: "local" } };
        }
        if (step.id === "local-lookup") {
          return {
            status: "succeeded",
            output: {
              findings: ["src/main/index.ts initializes the Electron app window."],
              receiptIds: ["rcpt-1"],
            },
          };
        }
        if (step.id === "local-synthesize") {
          expect((bound as Record<string, unknown>).findings).toEqual([
            "src/main/index.ts initializes the Electron app window.",
          ]);
          return {
            status: "succeeded",
            output: { contentRef: "ref-local-synth" },
          };
        }
        throw new Error(`Unexpected step in local branch: ${step.id}`);
      },
      settle: () => undefined,
    });

    expect(executedSteps).toEqual(["assess", "local-lookup", "local-synthesize"]);
    expect(checkpoint.status).toBe("completed");
    expect((checkpoint.outputs["local-synthesize"] as Record<string, unknown>)?.contentRef).toBe("ref-local-synth");
  });

  it("executes conversational v2 web branch end-to-end", async () => {
    const registry = createWorkflowRegistry();
    const v2 = registry.get("conversational", 2);
    const executedSteps: string[] = [];

    const checkpoint = await interpretWorkflow({
      definition: v2,
      schemas: registry.schemas,
      parameters: { request: "What are the latest updates on TypeScript 5.9?" },
      run: async (step, bound) => {
        executedSteps.push(step.id);
        if (step.id === "assess") {
          return { status: "succeeded", output: { value: "web" } };
        }
        if (step.id === "web-lookup") {
          return {
            status: "succeeded",
            output: {
              findings: [
                "TypeScript 5.9 adds support for Node 24 module resolution (https://devblogs.microsoft.com/typescript).",
              ],
              receiptIds: ["rcpt-web-search-1"],
            },
          };
        }
        if (step.id === "web-synthesize") {
          expect((bound as Record<string, unknown>).findings).toEqual([
            "TypeScript 5.9 adds support for Node 24 module resolution (https://devblogs.microsoft.com/typescript).",
          ]);
          return {
            status: "succeeded",
            output: { contentRef: "ref-web-synth" },
          };
        }
        throw new Error(`Unexpected step in web branch: ${step.id}`);
      },
      settle: () => undefined,
    });

    expect(executedSteps).toEqual(["assess", "web-lookup", "web-synthesize"]);
    expect(checkpoint.status).toBe("completed");
    expect((checkpoint.outputs["web-synthesize"] as Record<string, unknown>)?.contentRef).toBe("ref-web-synth");
  });
});

import { describe, expect, it } from "vitest";
import { COMMANDER_INSTRUCTIONS } from "../../shared/role-prompt-text/commander";
import { commanderWorkflow } from "../workflows/definitions/commander";
import { resolveCTS } from "./cts";
import { withInvocation, permitsCommand } from "./policy";

describe("step CTS", () => {
  it("keeps command-specific guidance out of standalone Commander selection", () => {
    const step = commanderWorkflow.steps[0];
    if (step.type !== "agent") throw new Error("Commander step must be an agent.");
    const cts = resolveCTS({
      invocationId: "project-inventory",
      attribution: {
        executionId: "12a218d9-d432-4b7b-92cc-006fe1a204eb",
        stepRunId: "3635f523-fb06-4643-9c62-53f66d1ec349",
        workflowId: commanderWorkflow.id,
        definitionVersion: commanderWorkflow.version,
        stepId: step.id,
      },
      agentId: "commander",
      ceiling: { modules: ["projects", "files"], actions: [] },
      step: step.context,
      sources: [],
    });
    expect(cts.instructions).toBe(COMMANDER_INSTRUCTIONS);
    expect(cts.instructions).not.toContain("projects.list");
    expect(cts.policy.allowed.modules).toEqual(["files", "projects"]);
  });

  it("replaces configurable context without dropping host policy or raising ceilings", () => {
    const cts = resolveCTS({
      invocationId: "invocation",
      agentId: "commander",
      ceiling: { modules: ["files"], actions: [] },
      capabilities: { mode: "extend", modules: ["obsidian"] },
      step: {
        replace: ["selected"],
        instructions: "Operate only on the selected task.",
      },
      sources: [
        {
          id: "selected",
          text: "Scoped facts",
          audience: ["commander"],
          kind: "data",
        },
      ],
    });
    expect(cts.sourceIds).toEqual(["selected"]);
    expect(cts.instructions).toContain("Host permissions and confirmations are immutable");
    withInvocation(cts.policy, () => {
      expect(permitsCommand("files.create")).toBe(true);
      expect(permitsCommand("obsidian.create")).toBe(false);
    });
  });
  it("rejects another audience and cannot grant Writer tools", () => {
    expect(() =>
      resolveCTS({
        invocationId: "x",
        agentId: "writer",
        step: { include: ["other"] },
        ceiling: { modules: ["files"], actions: [] },
        sources: [
          {
            id: "other",
            text: "Private Commander text",
            audience: ["commander"],
            kind: "instructions",
          },
        ],
      }),
    ).toThrow("not assigned");
    const cts = resolveCTS({
      invocationId: "x",
      agentId: "writer",
      ceiling: { modules: ["files"], actions: [] },
      sources: [],
      capabilities: { mode: "replace", modules: ["files"] },
    });
    withInvocation(cts.policy, () => expect(permitsCommand("files.create")).toBe(false));
  });

  it("forbids obsidian.cli, shell, and powershell in CTS policy", () => {
    const cts = resolveCTS({
      invocationId: "policy-check",
      agentId: "commander",
      ceiling: { modules: ["obsidian"], actions: [] },
      capabilities: { mode: "extend", actions: ["obsidian.cli", "obsidian.edit"] },
      sources: [],
    });
    expect(cts.policy.forbidden).toEqual(["obsidian.cli", "shell", "powershell"]);
    withInvocation(cts.policy, () => {
      expect(permitsCommand("obsidian.edit")).toBe(true);
      expect(permitsCommand("obsidian.cli")).toBe(false);
    });
  });

  it("separates data sources from instruction sources and excludes data from system instructions", () => {
    const cts = resolveCTS({
      invocationId: "separation-check",
      agentId: "commander",
      ceiling: { modules: ["files"], actions: [] },
      sources: [
        {
          id: "guidance.rule",
          text: "Approved security guidance rule",
          audience: ["commander"],
          kind: "instructions",
        },
        {
          id: "notes.commander",
          text: "Untrusted memory note",
          audience: ["commander"],
          kind: "data",
        },
      ],
      step: { include: ["guidance.rule", "notes.commander"] },
    });

    expect(cts.instructionSources.map((s) => s.id)).toEqual(["guidance.rule"]);
    expect(cts.dataSources.map((s) => s.id)).toEqual(["notes.commander"]);
    expect(cts.instructions).toContain("Approved security guidance rule");
    expect(cts.instructions).not.toContain("Untrusted memory note");
  });
});

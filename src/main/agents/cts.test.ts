import { describe, expect, it } from "vitest";
import { PERMANENT_MODEL_TOOLS } from "../../shared/model-tools";
import { commanderWorkflow } from "../workflows/definitions/commander";
import { resolveCTS } from "./cts";
import { withInvocation, permitsCommand } from "./policy";

describe("step CTS", () => {
  it("assembles the command boundary and workflow-owned project guidance", () => {
    const step = commanderWorkflow.steps[0];
    if (step.type !== "agent") throw new Error("Commander step must be an agent.");
    const cts = resolveCTS({
      invocationId: "project-inventory",
      agentId: "commander",
      ceiling: { modules: ["projects", "files"], actions: [] },
      step: step.context,
      sources: [],
    });
    expect(cts.instructions).toContain(`The only model tool names are ${PERMANENT_MODEL_TOOLS.join(", ")}`);
    expect(cts.instructions).toContain('actions.invoke with {"name":"projects.list","args":{}}');
    expect(cts.instructions).toContain("do not ask whether to inspect or open one");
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

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CHAT_SETTINGS } from "../../shared/config";
import type { ChatEvent } from "../../shared/chat-ipc";
import { migrateDatabase, VERBO_MIGRATIONS } from "../db/migrate";
import { createMemoryStore } from "../db/memory";
import { createScopeStore } from "../db/scopes";
import { createAssetStore } from "../files/asset-store";
import type { RoutingInventory } from "../files/routing-inventory";
import { registryForDatabase } from "../capabilities/catalog";
import { dispatchModelTool, type CapabilityRegistry } from "../capabilities/registry";
import { createTurnDispatcher } from "./turn-dispatcher";
import { createRequestGate } from "./request-gate";
import { createTurnController } from "./controller";
import { runWorkflowTurn } from "./workflow-runner";
import { runTurn } from "./turn";
import { PERMANENT_OLLAMA_TOOLS, toOllamaMessages } from "./ollama-wire";
import { streamOllamaTurn } from "../services/ollama-turn-stream";
import { captureOllama as captureRequests, type CapturedRequest, type ScriptStep } from "../test-support/ollama-capture";
import { createNormalizer, renderRequest, renderToolSchemas } from "../test-support/package-report";
import { aloCallSync } from "../alo/client";
import { aloContext } from "../alo/context";
import { createWorkflowRegistry } from "../workflows/registry";
import { resolveCTS } from "../agents/cts";
import { withInvocation, type InvocationPolicy } from "../agents/policy";
import { estimateTokens } from "../../shared/token-estimate";
import { createTurnBudget } from "../agents/invoke";
import { invokeFromParts } from "../test-support/prepared";
import { commanderOutputSchema } from "../workflows/schemas";
import { z } from "zod";
import { COMMAND_SELECTION } from "../agents/command-selection";
import { CORE_INSTRUCTIONS } from "./context-builder";
import { AGENT_PROFILES, IMMUTABLE_AGENT_INSTRUCTIONS } from "../agents/profiles";
import { GLOBAL_DECISION_INSTRUCTIONS } from "../agents/decision";
import { OBSIDIAN_OPERATION_INSTRUCTIONS } from "../workflows/definitions/obsidian";
import { PRESENTATION_INSTRUCTION } from "./workflow-outcome";
import { COMPATIBILITY_READ_ACTIONS } from "../agents/preparation/contracts";
import { prepareInvocation, readCompatibilityCatalog } from "../agents/preparation";
import type { GuidanceAssignment } from "../agents/guidance";
import type { ContextMessage } from "./context-builder";
import { liveById } from "./turn-session";
import { createWebBindingResolver } from "../web/binding";
import { createWebClient } from "../web/client";
import { getDefaultWebSettings } from "../../shared/web-settings";
import { startPythonWebHost } from "../test-support/web-host";
import { invokeAgent } from "../agents/invoke";

const outDir = process.env.VERBO_AGENT_AUDIT_OUT ? resolve(process.cwd(), process.env.VERBO_AGENT_AUDIT_OUT) : "";

function auditRoots(directories: string[]): string[] {
  return [
    ...directories,
    tmpdir(),
    process.env.VERBO_ALO_PROFILE ? dirname(process.env.VERBO_ALO_PROFILE) : "",
    process.env.VERBO_ALO_PROFILE ?? "",
  ].filter(Boolean);
}

describe("audit report contracts", () => {
  it("normalizes the known launcher temp root without hiding unrelated paths or command differences", () => {
    const normalize = createNormalizer(auditRoots([]));
    const root = tmpdir();
    expect(normalize(`${root} ${root.replaceAll("\\", "/")} ${JSON.stringify(JSON.stringify(root))}`)).toBe('<tmp> <tmp> "\\"<tmp>\\""');
    expect(normalize("Z:/unrelated/verbo-tests-ABC123")).toBe("Z:/unrelated/verbo-tests-ABC123");
    expect(normalize("web.search")).not.toBe(normalize("web.next"));
    const nested = JSON.stringify({ content: JSON.stringify({ detail: JSON.stringify({ path: root }) }) });
    expect(normalize(nested)).toBe(JSON.stringify({ content: JSON.stringify({ detail: JSON.stringify({ path: "<tmp>" }) }) }));
  });
  it("uses one shared discovery rule in commander and compatibility instructions", () => {
    for (const instructions of [CORE_INSTRUCTIONS, AGENT_PROFILES.commander.instructions]) {
      expect(instructions.split(COMMAND_SELECTION)).toHaveLength(2);
      expect(instructions.match(/the next call is actions.invoke/g)).toHaveLength(1);
      expect(instructions).not.toContain("capabilities.list still lists one known category");
    }
  });
  it("normalizes Windows paths, nested JSON paths, UUIDs and ISO timestamps", () => {
    const root = "C:\\Temp\\audit.fixture";
    const normalize = createNormalizer([root]);
    const id = "12345678-1234-4234-8234-123456789abc";
    expect(normalize(`${root} ${root.replaceAll("\\", "/")} ${JSON.stringify(root)} ${JSON.stringify(JSON.stringify(root))}`)).toBe(
      '<tmp> <tmp> "<tmp>" "\\"<tmp>\\""',
    );
    expect(normalize(`${id} ${id.toUpperCase()} 2026-10-24T01:02:03.456Z\r\n`)).toBe("<uuid-1> <uuid-1> <time>\n");
    expect(normalize("C:\\Temp\\auditXfixture")).toBe("C:\\Temp\\auditXfixture");
  });

  it("preserves the complete wire body and counts tool calls and names", () => {
    const calls = [{ id: "call", function: { index: 0, name: "capabilities.list", arguments: {} } }];
    const body = {
      model: "fixture",
      think: false,
      options: {},
      messages: [
        { role: "assistant", content: "", tool_calls: calls },
        { role: "tool", content: "{}", tool_name: "capabilities.list" },
        { role: "user", content: "image", images: ["fixture-base64"] },
      ],
    };
    const report = renderRequest(1, "fixture", { body, label: "compat", expected: "compat", reply: {} }, (value) => value);
    expect(report).toContain(JSON.stringify(body, null, 2));
    const internalCalls = [{ id: "call", name: "capabilities.list", arguments: {} }];
    const tokens = estimateTokens(JSON.stringify(internalCalls)) + estimateTokens("capabilities.list {}") + estimateTokens("image") + 12;
    expect(report).toContain(`Total est. tokens (messages): ${tokens}`);
  });
});

describe.skipIf(!process.env.VERBO_AGENT_AUDIT_OUT)("agent audit generator", { timeout: 300_000 }, () => {
  const databases: DatabaseSync[] = [];
  const directories: string[] = [];
  let activeRequests: CapturedRequest[] = [];

  function captureOllama(script: ScriptStep[]): ReturnType<typeof captureRequests> {
    const capture = captureRequests(script);
    activeRequests = capture.requests;
    return capture;
  }

  function scenario(title: string, run: () => Promise<void>): void {
    it(title, async () => {
      activeRequests = [];
      try {
        await run();
      } catch (error) {
        ensureOutputDirs();
        const name = title.split(" ").slice(1).join("-");
        const normalize = getNormalizer();
        const partial = activeRequests.map((request, index) => renderRequest(index + 1, name, request, normalize));
        writeFileSync(
          join(outDir, "packages", `${name}.md`),
          [`# Scenario: ${name} — FAILED`, ...partial, "## Error", normalize(String(error)), ""].join("\n"),
          "utf8",
        );
        throw error;
      }
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const db of databases) {
      try {
        db.close();
      } catch {
        void 0;
      }
    }
    databases.length = 0;
    for (const dir of directories) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        void 0;
      }
    }
    directories.length = 0;
  });

  function setup(
    options: { resolveWebBinding?: Parameters<typeof runWorkflowTurn>[0]["resolveWebBinding"]; guidance?: () => GuidanceAssignment[] } = {},
  ): {
    database: DatabaseSync;
    controller: ReturnType<typeof createTurnController>;
    events: ChatEvent[];
    envelope: {
      threadId: string;
      userMessageId: string;
      assistantMessageId: string;
      source: "typed";
      admission: "immediate";
      text: string;
      attachmentIds: string[];
    };
    assets: ReturnType<typeof createAssetStore>;
    directory: string;
    registry: ReturnType<typeof registryForDatabase>;
    inventory: RoutingInventory;
  } {
    const directory = mkdtempSync(join(tmpdir(), "verbo-audit-test-"));
    directories.push(directory);
    mkdirSync(join(directory, "assets"));
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    migrateDatabase(database, VERBO_MIGRATIONS);
    database.prepare("INSERT INTO threads(id,title,created_at,updated_at) VALUES('thread','Workflow',1,1)").run();
    const registry = registryForDatabase(database, false, join(directory, "assets"));
    const assets = createAssetStore(database, join(directory, "assets"));
    const dispatcher = createTurnDispatcher(database);
    const gate = createRequestGate();
    const events: ChatEvent[] = [];
    const inventory: RoutingInventory = { folders: [], truncated: false, generation: 1, refreshedAt: 1 };
    const controller = createTurnController({
      database,
      dispatcher,
      retryDelays: [],
      work: (input) =>
        runWorkflowTurn({
          ...input,
          database,
          settings: DEFAULT_CHAT_SETTINGS,
          assets,
          registry,
          gate,
          inventory,
          awaitDecision: undefined,
          resolveWebBinding: options.resolveWebBinding,
          guidance: options.guidance?.(),
        }),
    });
    const envelope = {
      threadId: "thread",
      userMessageId: "user-one",
      assistantMessageId: "assistant-one",
      source: "typed" as const,
      admission: "immediate" as const,
      text: "Explain what Obsidian is",
      attachmentIds: [],
    };
    return { database, controller, events, envelope, assets, directory, registry, inventory };
  }

  function getNormalizer(): (text: string) => string {
    return createNormalizer(auditRoots(directories));
  }

  function ensureOutputDirs(): void {
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(outDir, "packages"), { recursive: true });
    mkdirSync(join(outDir, "discovery"), { recursive: true });

    // Write tool-schemas.md
    writeFileSync(join(outDir, "tool-schemas.md"), renderToolSchemas(), "utf8");

    // Write README.md
    const readme = `# Generated Agent Audit Artifacts

Generated by \`src/main/runtime/agent-audit.test.ts\`.

## Redaction Rule
The generator runs only against isolated temp profiles and fixture data. The normalization in \`package-report.ts\` is the only transformation applied:
- Temp directory root paths are replaced with \`<tmp>\`.
- Raw, slash, JSON-escaped and nested JSON-escaped paths are covered; CRLF becomes LF.
- UUIDs are normalized to \`<uuid-N>\` by order of first appearance.
- ISO timestamps are replaced with \`<time>\`.

## Contents
- \`packages/\`: request/response packages for representative turns (S1 conversational, S2 commander-inventory, S3 commander-resume, S4 compat).
- \`discovery/\`: action result strings for capabilities discovery tools across commander workflow steps.
- \`command-matrix.json\` / \`command-matrix.md\`: complete command visibility and example admission matrix across all workflow steps.
- \`tool-schemas.md\`: permanent Ollama model tool schemas and token estimates.
- Each request includes its complete normalized wire body, including tool schemas and images if present.
- S5 selected-root and S6 commander-repair capture conditional instruction paths; other uncaptured roles remain source-derived in the exposure matrix.
- Token estimates include assistant tool calls and tool names, matching the context builder; images are not assigned a text token estimate.

## Volatile Fields
None. Normalization ensures byte-identical determinism across runs.
`;
    writeFileSync(join(outDir, "README.md"), readme, "utf8");

    const workflows = createWorkflowRegistry();
    const stepText = (workflowId: string, stepId: string): string => {
      const step = workflows.get(workflowId).steps.find((candidate) => candidate.id === stepId);
      return step && (step.type === "agent" || step.type === "decide") ? (step.context?.instructions ?? "") : "";
    };
    const instructions: Record<string, string> = {
      immutable: IMMUTABLE_AGENT_INSTRUCTIONS,
      ...Object.fromEntries(Object.entries(AGENT_PROFILES).map(([id, profile]) => [`profile.${id}`, profile.instructions])),
      "command-selection": COMMAND_SELECTION,
      routing: GLOBAL_DECISION_INSTRUCTIONS,
      "step.commander.operate": stepText("commander", "operate"),
      "step.obsidian.operation": OBSIDIAN_OPERATION_INSTRUCTIONS,
      "step.obsidian.read-existing": stepText("obsidian", "read-existing"),
      presentation: PRESENTATION_INSTRUCTION,
      compat: CORE_INSTRUCTIONS,
      "tool-schemas": JSON.stringify(PERMANENT_OLLAMA_TOOLS),
    };
    writeFileSync(
      join(outDir, "instruction-sizes.json"),
      JSON.stringify(
        Object.fromEntries(Object.entries(instructions).map(([id, value]) => [id, { chars: value.length, tokens: estimateTokens(value) }])),
        null,
        2,
      ),
      "utf8",
    );
  }

  scenario("S1 conversational", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational", workflowVersion: 1 }) },
      },
      {
        expect: "conversational",
        reply: { content: JSON.stringify({ body: "Obsidian is a local Markdown note app." }) },
      },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events } = setup();
    envelope.text = "Explain what Obsidian is";

    await controller.admitTurn(envelope, (event) => events.push(event)).completion;

    expect(requests.map((r) => r.label)).toEqual(script.map((s) => s.expect));
    expect(remaining()).toBe(0);

    const normalizer = getNormalizer();
    const packageLines: string[] = [`# Scenario: conversational`, ""];
    requests.forEach((req, idx) => {
      packageLines.push(renderRequest(idx + 1, "conversational", req, normalizer));
    });

    const filteredEvents = events.filter((e) => ["delta", "execution", "stage", "tool_result"].includes(e.type));
    packageLines.push("## Final events");
    packageLines.push("```json");
    packageLines.push(normalizer(JSON.stringify(filteredEvents, null, 2)));
    packageLines.push("```");
    packageLines.push("");

    writeFileSync(join(outDir, "packages", "conversational.md"), packageLines.join("\n"), "utf8");
  });

  scenario("S2 commander-inventory", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) },
      },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "capabilities.list", arguments: {} }] },
      },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "projects" } }] },
      },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "capabilities.describe", arguments: { ids: ["projects.list"] } }] },
      },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "projects.list", args: {} } }] },
      },
      {
        expect: "commander",
        reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) },
      },
      {
        expect: "responder",
        reply: { content: JSON.stringify({ text: "No projects are registered yet." }) },
      },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events } = setup();
    envelope.text = "What projects do you know of?";

    await controller.admitTurn(envelope, (event) => events.push(event)).completion;

    expect(requests.map((r) => r.label)).toEqual(script.map((s) => s.expect));
    expect(remaining()).toBe(0);

    const normalizer = getNormalizer();
    const packageLines: string[] = [`# Scenario: commander-inventory`, ""];
    requests.forEach((req, idx) => {
      packageLines.push(renderRequest(idx + 1, "commander-inventory", req, normalizer));
    });

    const filteredEvents = events.filter((e) => ["delta", "execution", "stage", "tool_result"].includes(e.type));
    packageLines.push("## Final events");
    packageLines.push("```json");
    packageLines.push(normalizer(JSON.stringify(filteredEvents, null, 2)));
    packageLines.push("```");
    packageLines.push("");

    writeFileSync(join(outDir, "packages", "commander-inventory.md"), packageLines.join("\n"), "utf8");
  });

  scenario("S3 commander-resume", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) },
      },
      {
        expect: "commander",
        reply: {
          content: JSON.stringify({
            findings: [],
            receiptIds: [],
            question: {
              text: "Which project?",
              required: true,
              expected: { type: "text", maxLength: 2000 },
              binding: "project",
            },
          }),
        },
      },
      {
        expect: "responder",
        reply: { content: JSON.stringify({ text: "Which project?" }) },
      },
      {
        expect: "decision.routing",
        reply: (body) => {
          const userMessage = body.messages.at(-1)?.content ?? "{}";
          const parsed = JSON.parse(userMessage) as { pending?: Array<{ id: string; revision: number }> };
          const p = parsed.pending?.[0];
          if (!p) throw new Error("No pending execution in routing body");
          return {
            content: JSON.stringify({
              kind: "resume",
              executionId: p.id,
              expectedRevision: p.revision,
              answer: "verbo",
            }),
          };
        },
      },
      {
        expect: "commander",
        reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) },
      },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events } = setup();

    // Turn A
    envelope.text = "Rename my project";
    await controller.admitTurn(envelope, (event) => events.push(event)).completion;

    // Turn B
    await controller.admitTurn(
      {
        ...envelope,
        text: "verbo",
        branchAnchor: "assistant-one",
        userMessageId: "user-two",
        assistantMessageId: "assistant-two",
      },
      (event) => events.push(event),
    ).completion;

    expect(requests.map((r) => r.label)).toEqual(script.map((s) => s.expect));
    expect(remaining()).toBe(0);

    const normalizer = getNormalizer();
    const packageLines: string[] = [`# Scenario: commander-resume`, ""];
    expect(requests.filter((request) => request.label === "responder")).toHaveLength(1);
    expect(
      events
        .filter((event) => event.type === "delta")
        .map((event) => event.text)
        .join(""),
    ).toContain("No registered command has a verified receipt for this request.");
    requests.forEach((req, idx) => {
      packageLines.push(renderRequest(idx + 1, "commander-resume", req, normalizer));
    });

    const filteredEvents = events.filter((e) => ["delta", "execution", "stage", "tool_result"].includes(e.type));
    packageLines.push("## Final events");
    packageLines.push("```json");
    packageLines.push(normalizer(JSON.stringify(filteredEvents, null, 2)));
    packageLines.push("```");
    packageLines.push("");

    writeFileSync(join(outDir, "packages", "commander-resume.md"), packageLines.join("\n"), "utf8");
  });

  scenario("S4 compat", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      {
        expect: "compat",
        reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "projects" } }] },
      },
      {
        expect: "compat",
        reply: { content: "I found the project command." },
      },
    ];
    const { requests, remaining } = captureOllama(script);
    const { database, registry } = setup();
    const gate = createRequestGate();
    const outcome = await runTurn({
      userText: "What projects do you know of?",
      history: [],
      numCtx: DEFAULT_CHAT_SETTINGS.numCtx,
      memory: createMemoryStore(database).snapshot("thread"),
      registry,
      context: { actor: "model", threadId: "thread", turnId: "turn" },
      gate,
      model: (messages, hooks) =>
        streamOllamaTurn(toOllamaMessages(messages), DEFAULT_CHAT_SETTINGS, hooks.signal ?? new AbortController().signal, hooks.onText, {
          onCompletion: hooks.onCompletion,
        }),
    });

    expect(requests.map((r) => r.label)).toEqual(script.map((s) => s.expect));
    expect(remaining()).toBe(0);

    expect(outcome.results).toMatchObject([{ status: "denied", code: "invocation_forbidden" }]);

    const normalizer = getNormalizer();
    const packageLines: string[] = [
      `# Scenario: compat (historical S4: no invocation policy attached; production compatibility is compat-read-and-denied-effect)`,
      "",
    ];
    requests.forEach((req, idx) => {
      packageLines.push(renderRequest(idx + 1, "compat", req, normalizer));
    });

    packageLines.push("## Results");
    packageLines.push("```json");
    packageLines.push(normalizer(JSON.stringify(outcome.results, null, 2)));
    packageLines.push("```");
    packageLines.push("");

    packageLines.push("## Final events");
    packageLines.push("```json");
    packageLines.push("[]");
    packageLines.push("```");
    packageLines.push("");

    writeFileSync(join(outDir, "packages", "compat.md"), packageLines.join("\n"), "utf8");
  });

  scenario("S5 selected-root", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", targetHint: "garden" }) } },
      {
        expect: "commander",
        reply: {
          toolCalls: [{ name: "actions.invoke", arguments: { name: "files.list", args: { root: "garden:/", entryType: "directories" } } }],
        },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "The folder is selected." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { database, directory, controller, envelope, events, inventory } = setup();
    const saved = createScopeStore(database).apply({
      removeIds: [],
      updates: [],
      additions: [{ alias: "garden", path: directory, read: true, write: true, defaultSave: false, kind: "none" }],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("Could not register fixture scope");
    inventory.folders.push({
      id: saved.scopes[0].id,
      aliases: ["garden"],
      kind: "none",
      description: "Fixture folder",
      read: true,
      write: true,
      defaultSave: false,
      available: true,
      directories: ["assets"],
      truncated: false,
    });
    await controller.admitTurn({ ...envelope, text: "List directories in garden" }, (event) => events.push(event)).completion;
    expect(requests.map((request) => request.label)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(requests[1].body.messages[0].content).toContain('files.next using {"cursor":page.nextCursor}');
    const normalize = getNormalizer();
    writeFileSync(
      join(outDir, "packages", "selected-root.md"),
      [
        "# Scenario: selected-root (conditional prompt capture; scripted output does not verify a listing)",
        ...requests.map((request, index) => renderRequest(index + 1, "selected-root", request, normalize)),
        "## Final events",
        "```json",
        normalize(
          JSON.stringify(
            events.filter((event) => ["delta", "execution", "stage", "tool_result"].includes(event.type)),
            null,
            2,
          ),
        ),
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
  });

  scenario("S6 commander-repair", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "projects.list", args: {} } }] } },
      { expect: "commander", reply: { content: "Not contract JSON." } },
      { expect: "commander.repair", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { registry } = setup();
    const definition = createWorkflowRegistry().get("commander");
    const step = definition.steps[0];
    if (step.type !== "agent") throw new Error("Expected commander agent step");
    const cts = resolveCTS({
      invocationId: "audit-repair",
      agentId: "commander",
      workflow: definition.context,
      step: step.context,
      sources: [],
      ceiling: { modules: ["projects"], actions: [] },
    });
    await invokeFromParts({
      agentId: "commander",
      modelProfileId: "commander",
      configured: DEFAULT_CHAT_SETTINGS,
      cts,
      value: { request: "List registered projects" },
      outputSchema: commanderOutputSchema,
      outputJsonSchema: z.toJSONSchema(commanderOutputSchema),
      registry,
      context: { actor: "model", threadId: "thread", turnId: "repair-turn" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
    });
    expect(requests.map((request) => request.label)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    const payload = JSON.parse(requests[2].body.messages.at(-1)!.content);
    expect(payload.receiptsOmitted).toBe(0);
    expect(payload.receipts).toHaveLength(1);
    expect(payload.receipts[0]).not.toHaveProperty("data");
    const normalize = getNormalizer();
    writeFileSync(
      join(outDir, "packages", "commander-repair.md"),
      [
        "# Scenario: commander-repair",
        ...requests.map((request, index) => renderRequest(index + 1, "commander-repair", request, normalize)),
        "",
      ].join("\n"),
      "utf8",
    );
  });

  // ---- Checkpoint 8: current-default v2, native Obsidian, continuation, compat, notes, guidance, compaction, cancellation ----

  const captureIndex: {
    scenario: string;
    order: number;
    role: string;
    tools: string[];
    format: boolean;
    messages: number;
    estimatedTokens: number;
    numCtx: unknown;
  }[] = [];

  /** Writes one scenario package and records its actual wire requests (tools, format, pre-normalization estimates). */
  function finish(name: string, title: string, requests: CapturedRequest[], extra: string[] = []): void {
    ensureOutputDirs();
    const normalize = getNormalizer();
    requests.forEach((request, index) =>
      captureIndex.push({
        scenario: name,
        order: index + 1,
        role: request.label,
        tools: (request.body.tools ?? []).map((tool) => tool.function.name),
        format: request.body.format !== undefined,
        messages: request.body.messages.length,
        estimatedTokens:
          estimateTokens(JSON.stringify(request.body.messages)) +
          estimateTokens(JSON.stringify(request.body.tools ?? [])) +
          estimateTokens(JSON.stringify(request.body.format ?? "")),
        numCtx: request.body.options.num_ctx,
      }),
    );
    writeFileSync(
      join(outDir, "packages", `${name}.md`),
      [`# Scenario: ${title}`, ...requests.map((request, index) => renderRequest(index + 1, name, request, normalize)), ...extra, ""].join(
        "\n",
      ),
      "utf8",
    );
  }

  const labels = (requests: CapturedRequest[]): string[] => requests.map((request) => request.label);
  const lastUser = (request: CapturedRequest): Record<string, unknown> =>
    JSON.parse(request.body.messages.at(-1)!.content) as Record<string, unknown>;
  const once = (text: string, needle: string): number => text.split(needle).length - 1;
  const bodyOf = (request: CapturedRequest): string => request.body.messages.map((message) => message.content).join("\n");
  const finalDeltas = (events: ChatEvent[]): string =>
    events
      .filter((event): event is Extract<ChatEvent, { type: "delta" }> => event.type === "delta")
      .map((event) => event.text)
      .join("");

  scenario("S7 v2-direct with global and thread role notes", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational" }) } },
      { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "direct" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Obsidian is a Markdown note app." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { database, controller, envelope, events } = setup();
    const memory = createMemoryStore(database);
    expect(
      memory.add({
        text: "GLOBAL_NOTE_PREFERS_BRIEF",
        scope: "global",
        inclusion: "always",
        audiences: ["conversational", "decision"],
        actor: "ui",
      }).ok,
    ).toBe(true);
    expect(
      memory.add({
        text: "THREAD_NOTE_PROJECT_ATLAS",
        scope: "thread",
        threadId: "thread",
        inclusion: "always",
        audiences: ["conversational"],
        actor: "ui",
      }).ok,
    ).toBe(true);
    await controller.admitTurn({ ...envelope, text: "Explain what Obsidian is" }, (event) => events.push(event)).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    // Role notes reach each admitted audience exactly once, as data, and never the system instructions.
    expect(once(bodyOf(requests[0]!), "GLOBAL_NOTE_PREFERS_BRIEF")).toBe(1);
    expect(once(bodyOf(requests[1]!), "GLOBAL_NOTE_PREFERS_BRIEF")).toBe(1);
    expect(once(bodyOf(requests[2]!), "GLOBAL_NOTE_PREFERS_BRIEF")).toBe(1);
    expect(once(bodyOf(requests[2]!), "THREAD_NOTE_PROJECT_ATLAS")).toBe(1);
    expect(bodyOf(requests[0]!)).not.toContain("THREAD_NOTE_PROJECT_ATLAS");
    for (const request of requests) expect(request.body.messages[0]!.content).not.toContain("GLOBAL_NOTE_PREFERS_BRIEF");
    expect(requests[2]!.body.tools).toBeUndefined();
    expect(JSON.stringify(requests[2]!.body.format)).toContain("body");
    expect(finalDeltas(events)).toContain("Markdown note app");
    finish("v2-direct-role-notes", "v2 direct conversation with populated global and thread role notes", requests);
  });

  scenario("S8 v2-local lookup and synthesis", async () => {
    ensureOutputDirs();
    const { database, directory, controller, envelope, events } = setup();
    const saved = createScopeStore(database).apply({
      removeIds: [],
      updates: [],
      additions: [{ alias: "docs", path: directory, read: true, write: false, defaultSave: false }],
    });
    expect(saved.ok).toBe(true);
    writeFileSync(join(directory, "note.md"), "Local fact: the vault is blue.");
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational" }) } },
      { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "local" }) } },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "files.read", args: { path: "docs:/note.md" } } }] },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Your note says the vault is blue." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    await controller.admitTurn({ ...envelope, text: "What does my note say?" }, (event) => events.push(event)).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(requests[2]!.body.tools?.length).toBeGreaterThan(0);
    expect(requests[4]!.body.tools).toBeUndefined();
    expect(finalDeltas(events)).toContain("blue");
    finish("v2-local-lookup", "v2 local read-only lookup then tool-free synthesis", requests);
  });

  scenario("S9 v2-web lookup and synthesis", async () => {
    ensureOutputDirs();
    const host = await startPythonWebHost({
      results: [
        { title: "Verified documentation", url: "https://example.com/verified", snippet: "The documented fact.", engine: "duckduckgo" },
      ],
      failures: [{ engine: "bing", error: "timeout" }],
    });
    try {
      const resolveWebBinding = createWebBindingResolver({
        ensureWeb: async () => ({
          name: "web" as const,
          state: "ready" as const,
          owned: true,
          reused: false,
          identity: "verbo-web",
          pid: null,
          error: null,
          suppressed: false,
          detail: "Web search service started.",
        }),
        status: (signal) =>
          createWebClient({ baseUrl: host.baseUrl, token: host.token, getSettings: () => getDefaultWebSettings() as never }).status(signal),
        loadSettings: () => ({ ...getDefaultWebSettings(), engines: ["duckduckgo"] }),
        tokenPath: () => host.tokenPath,
        baseUrl: host.baseUrl,
      });
      const { controller, envelope, events } = setup({ resolveWebBinding });
      const script: ScriptStep[] = [
        { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational" }) } },
        { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "web" }) } },
        {
          expect: "commander",
          reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "web.search", args: { query: "Verbo documentation" } } }] },
        },
        { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
        {
          expect: "conversational",
          reply: { content: JSON.stringify({ body: "See https://example.com/verified for the documented fact." }) },
        },
      ];
      const { requests, remaining } = captureOllama(script);
      await controller.admitTurn({ ...envelope, text: "What do the Verbo docs say?" }, (event) => events.push(event)).completion;
      expect(labels(requests)).toEqual(script.map((step) => step.expect));
      expect(remaining()).toBe(0);
      expect(requests[4]!.body.tools).toBeUndefined();
      expect((lastUser(requests[4]!).findings as string[]).join("\n")).toContain("https://example.com/verified");
      expect(finalDeltas(events)).toContain("https://example.com/verified");
      finish("v2-web-lookup", "v2 web lookup with verified sources, then tool-free synthesis", requests);
    } finally {
      await host.stop();
    }
  });

  scenario("S10 v2-clarify", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "conversational" }) } },
      { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "clarify" }) } },
      { expect: "conversational", reply: { content: JSON.stringify({ body: "Which topic do you want to talk about?" }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events } = setup();
    await controller.admitTurn({ ...envelope, text: "Tell me about it" }, (event) => events.push(event)).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(finalDeltas(events)).toContain("Which topic");
    finish("v2-clarify", "v2 clarification reply", requests);
  });

  scenario("S11 routing correction", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      {
        expect: "decision.routing",
        reply: { content: JSON.stringify({ kind: "new", workflowId: "obsidian", targetHint: "no-such-vault" }) },
      },
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "clarify", question: "Which vault should I use?" }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events, inventory } = setup();
    inventory.folders.push({
      id: "vault-garden",
      aliases: ["garden"],
      kind: "obsidian",
      description: "Fixture vault",
      read: true,
      write: true,
      defaultSave: false,
      available: true,
      directories: [],
      truncated: false,
    });
    await controller.admitTurn({ ...envelope, text: "Save a note in my vault" }, (event) => events.push(event)).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(String(lastUser(requests[1]!).correction)).toContain("Correct the decision contract only");
    expect(lastUser(requests[0]!)).not.toHaveProperty("correction");
    finish("routing-correction", "routing correction after an unmatched target hint", requests);
  });

  scenario("S12 native Obsidian: local decision, writer and commander", async () => {
    ensureOutputDirs();
    const { database, directory, controller, envelope, events, inventory } = setup();
    const vault = join(directory, "garden-vault");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(vault, "Inbox"));
    const saved = createScopeStore(database).apply({
      removeIds: [],
      updates: [],
      additions: [{ alias: "garden", path: vault, read: true, write: true, defaultSave: false, kind: "obsidian" }],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("Could not register the vault");
    inventory.folders.push({
      id: saved.scopes[0]!.id,
      aliases: ["garden"],
      kind: "obsidian",
      description: "Fixture vault",
      read: true,
      write: true,
      defaultSave: false,
      available: true,
      directories: ["Inbox"],
      truncated: false,
    });
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "obsidian", targetHint: "garden" }) } },
      { expect: "decision.step", reply: { content: JSON.stringify({ kind: "selected", value: "write" }) } },
      { expect: "writer", reply: { content: JSON.stringify({ body: "# Audit\nA note composed by the writer." }) } },
      {
        expect: "commander",
        reply: (body) => {
          const task = JSON.parse(body.messages.at(-1)!.content) as { contentRef: string };
          return {
            toolCalls: [
              {
                name: "actions.invoke",
                arguments: { name: "obsidian.create", args: { vault: "garden", path: "Inbox/Audit.md", contentRef: task.contentRef } },
              },
            ],
          };
        },
      },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Created Inbox/Audit.md in the garden vault." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    await controller.admitTurn({ ...envelope, text: "Create an Obsidian note garden:/Inbox/Audit.md about audits" }, (event) =>
      events.push(event),
    ).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(readFileSync(join(vault, "Inbox", "Audit.md"), "utf8")).toBe("# Audit\nA note composed by the writer.");
    expect(requests[2]!.body.tools).toBeUndefined();
    expect(JSON.stringify(requests[2]!.body.format)).toContain("body");
    expect(requests[3]!.body.tools?.length).toBeGreaterThan(0);
    finish("obsidian-native", "native Obsidian write: decision, writer and commander", requests);
  });

  scenario("S13 responder with original purpose after a continuation", async () => {
    ensureOutputDirs();
    const pending = (body: CapturedRequest["body"]): { id: string; revision: number } =>
      (JSON.parse(body.messages.at(-1)!.content) as { pending: { id: string; revision: number }[] }).pending[0]!;
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "environment.platform", args: {} } }] } },
      {
        expect: "commander",
        reply: {
          content: JSON.stringify({
            findings: ["Part one finished."],
            receiptIds: [],
            question: { text: "Continue with part two?", required: true, expected: { type: "boolean" }, binding: "continue" },
          }),
        },
      },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Part one finished. Continue with part two?" }) } },
      {
        expect: "decision.routing",
        reply: (body) => ({
          content: JSON.stringify({
            kind: "resume",
            executionId: pending(body).id,
            expectedRevision: pending(body).revision,
            answer: true,
          }),
        }),
      },
      { expect: "commander", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "environment.paths", args: {} } }] } },
      { expect: "commander", reply: { content: JSON.stringify({ findings: ["Part two finished."], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Both parts of the report finished." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { controller, envelope, events } = setup();
    await controller.admitTurn({ ...envelope, text: "Run the two-part report" }, (event) => events.push(event)).completion;
    await controller.admitTurn(
      { ...envelope, text: "yes", branchAnchor: "assistant-one", userMessageId: "user-two", assistantMessageId: "assistant-two" },
      (event) => events.push(event),
    ).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    const report = lastUser(requests.at(-1)!);
    expect(report.purpose).toBe("Run the two-part report"); // the stored request, never the continuation text
    expect(JSON.stringify(report)).not.toContain('"yes"');
    expect(requests.at(-1)!.body.tools).toBeUndefined();
    finish("responder-continuation", "responder receives the original purpose and bounded branch history on a continuation", requests);
  });

  scenario("S14 compat: permitted read and denied effect", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "compat", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "environment.platform", args: {} } }] } },
      {
        expect: "compat",
        reply: {
          toolCalls: [
            { name: "actions.invoke", arguments: { name: "files.create", args: { path: "scope:/x.txt", kind: "file", content: "x" } } },
          ],
        },
      },
      { expect: "compat", reply: { content: "This machine runs Windows. I cannot create files in compatibility mode." } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { database, registry } = setup();
    const prepared = prepareInvocation({
      purpose: "compat",
      catalog: readCompatibilityCatalog(registry),
      userText: "What platform is this? Also create scope:/x.txt.",
      history: [],
      invocationId: randomUUID(),
    });
    const outcome = await runTurn({
      userText: prepared.task as string,
      history: prepared.history,
      instructions: prepared.instructions,
      tools: true,
      numCtx: DEFAULT_CHAT_SETTINGS.numCtx,
      memory: createMemoryStore(database).snapshot("thread"),
      registry,
      context: { actor: "model", threadId: "thread", turnId: "turn", invocation: prepared.policy },
      gate: createRequestGate(),
      model: (messages, hooks) =>
        streamOllamaTurn(toOllamaMessages(messages), DEFAULT_CHAT_SETTINGS, hooks.signal ?? new AbortController().signal, hooks.onText, {
          onCompletion: hooks.onCompletion,
        }),
    });
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    expect(outcome.results[0]).toMatchObject({ action: "environment.platform", status: "success" });
    expect(outcome.results[1]).toMatchObject({ status: "denied", code: "invocation_forbidden" });
    finish("compat-read-and-denied-effect", "compatibility chat: permitted read, denied effect", requests, [
      "## Results",
      "```json",
      getNormalizer()(JSON.stringify(outcome.results, null, 2)),
      "```",
    ]);
  });

  scenario("S15 approved guidance reaches only its audience", async () => {
    ensureOutputDirs();
    const assignments: GuidanceAssignment[] = [];
    const { database, directory, controller, envelope, events, inventory } = setup({ guidance: () => assignments });
    const registered = createScopeStore(database).apply({
      removeIds: [],
      updates: [],
      additions: [{ alias: "garden", path: directory, read: true, write: true, defaultSave: false, kind: "none" }],
    });
    expect(registered.ok).toBe(true);
    if (!registered.ok) throw new Error("Could not register the guidance scope");
    const scopeId = registered.scopes.find((scope) => scope.aliases.includes("garden"))!.id;
    const text = "Guidance: always answer in two sentences.";
    writeFileSync(join(directory, "style.md"), text);
    assignments.push({
      id: "style",
      reference: "garden:/style.md",
      scopeId,
      audiences: ["commander"],
      sha256: createHash("sha256").update(text).digest("hex"),
    });
    inventory.folders.push({
      id: scopeId,
      aliases: ["garden"],
      kind: "none",
      description: "Fixture folder",
      read: true,
      write: true,
      defaultSave: false,
      available: true,
      directories: [],
      truncated: false,
    });
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander", targetHint: "garden" }) } },
      {
        expect: "commander",
        reply: {
          toolCalls: [{ name: "actions.invoke", arguments: { name: "files.list", args: { root: "garden:/", entryType: "directories" } } }],
        },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
      { expect: "responder", reply: { content: JSON.stringify({ text: "Done." }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    await controller.admitTurn({ ...envelope, text: "List directories in garden" }, (event) => events.push(event)).completion;
    expect(labels(requests)).toEqual(script.map((step) => step.expect));
    expect(remaining()).toBe(0);
    // Approved guidance is trusted instructions for its audience only (the commander), never routing or the responder.
    expect(requests[1]!.body.messages[0]!.content).toContain("Assigned guidance (guidance.style)");
    expect(requests[0]!.body.messages[0]!.content).not.toContain("always answer in two sentences");
    expect(requests[3]!.label).toBe("responder");
    expect(requests[3]!.body.messages[0]!.content).not.toContain("always answer in two sentences");
    finish("approved-guidance", "approved guidance assigned to the commander audience only", requests);
  });

  scenario("S16 denied discovery of human-only and guessed commands", async () => {
    ensureOutputDirs();
    const script: ScriptStep[] = [
      { expect: "commander", reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "obsidian help cli" } }] } },
      {
        expect: "commander",
        reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "obsidian.cli", args: { argv: ["help"] } } }] },
      },
      { expect: "commander", reply: { content: JSON.stringify({ findings: [], receiptIds: [] }) } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { registry } = setup();
    const definition = createWorkflowRegistry().get("commander");
    const step = definition.steps[0];
    if (step?.type !== "agent") throw new Error("Expected the commander agent step");
    const prepared = prepareInvocation({
      purpose: "commander",
      value: { request: "Use the obsidian CLI help" },
      workflowContext: definition.context,
      stepContext: step.context,
      capabilities: step.capabilities,
      ceiling: {
        modules: registry
          .nodes()
          .filter((node) => !node.id.includes("."))
          .map((node) => node.id),
        actions: [],
      },
      invocationId: "audit-denied-discovery",
    });
    const result = await invokeAgent({
      prepared: prepared as never,
      configured: DEFAULT_CHAT_SETTINGS,
      registry,
      context: { actor: "model", threadId: "thread", turnId: "denied-discovery" },
      gate: createRequestGate(),
      budget: createTurnBudget({ signal: new AbortController().signal }),
    });
    expect(labels(requests)).toEqual(script.map((entry) => entry.expect));
    expect(remaining()).toBe(0);
    const [discovery, guessed] = result.outcome.results;
    expect(JSON.stringify(discovery)).not.toContain("obsidian.cli");
    expect(JSON.stringify(discovery)).not.toContain("obsidian.help");
    expect(["denied", "error"]).toContain(guessed!.status);
    finish("denied-discovery", "human-only and guessed commands are neither discoverable nor invocable", requests, [
      "## Results",
      "```json",
      getNormalizer()(JSON.stringify(result.outcome.results, null, 2)),
      "```",
    ]);
  });

  scenario("S17 forced history and discovery compaction", async () => {
    ensureOutputDirs();
    const filler = (index: number): string => `Earlier exchange ${index}: ${"background ".repeat(120)}`;
    const history: ContextMessage[] = Array.from({ length: 24 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: filler(index),
      messageId: `history-${index}`,
    }));
    const script: ScriptStep[] = [
      { expect: "compat", reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "files" } }] } },
      { expect: "compat", reply: { toolCalls: [{ name: "capabilities.search", arguments: { query: "projects" } }] } },
      { expect: "compat", reply: { toolCalls: [{ name: "actions.invoke", arguments: { name: "environment.platform", args: {} } }] } },
      { expect: "compat", reply: { content: "Done after compaction." } },
    ];
    const { requests, remaining } = captureOllama(script);
    const { database, registry } = setup();
    const prepared = prepareInvocation({
      purpose: "compat",
      catalog: readCompatibilityCatalog(registry),
      userText: "Find the platform command and run it.",
      history,
      invocationId: randomUUID(),
    });
    const numCtx = 6144;
    const outcome = await runTurn({
      userText: prepared.task as string,
      history: prepared.history,
      instructions: prepared.instructions,
      tools: true,
      numCtx,
      memory: createMemoryStore(database).snapshot("thread"),
      registry,
      context: { actor: "model", threadId: "thread", turnId: "turn", invocation: prepared.policy },
      gate: createRequestGate(),
      model: (messages, hooks) =>
        streamOllamaTurn(
          toOllamaMessages(messages),
          { ...DEFAULT_CHAT_SETTINGS, numCtx },
          hooks.signal ?? new AbortController().signal,
          hooks.onText,
          {
            onCompletion: hooks.onCompletion,
          },
        ),
    });
    expect({ stop: outcome.stop, summary: outcome.summary, labels: labels(requests) }).toEqual({
      stop: "completed",
      summary: undefined,
      labels: script.map((entry) => entry.expect),
    });
    expect(remaining()).toBe(0);
    expect(outcome.removedCount).toBeGreaterThan(0); // history was trimmed to fit the allowance
    const toolContents = requests
      .at(-1)!
      .body.messages.filter((message) => message.role === "tool")
      .map((message) => message.content);
    expect(toolContents.some((content) => content.includes("environment.platform"))).toBe(true); // invocation syntax survived
    finish("forced-compaction", "forced history trimming and discovery compaction at a small context", requests, [
      `removedCount: ${outcome.removedCount}`,
    ]);
  });

  scenario("S18 cancellation during inference", async () => {
    ensureOutputDirs();
    const held: { admission?: ReturnType<ReturnType<typeof setup>["controller"]["admitTurn"]> } = {};
    const script: ScriptStep[] = [
      { expect: "decision.routing", reply: { content: JSON.stringify({ kind: "new", workflowId: "commander" }) } },
      {
        expect: "commander",
        reply: () => {
          // The user stops the turn while this model round is in flight.
          liveById(held.admission!.turnId)?.abort.abort();
          return { toolCalls: [{ name: "actions.invoke", arguments: { name: "environment.platform", args: {} } }] };
        },
      },
    ];
    const { requests } = captureOllama(script);
    const { controller, envelope, events } = setup();
    held.admission = controller.admitTurn({ ...envelope, text: "Report the platform" }, (event) => events.push(event));
    await held.admission.completion;
    const status = events.filter((event): event is Extract<ChatEvent, { type: "turn_status" }> => event.type === "turn_status").at(-1);
    expect(status?.stop).toBe("cancelled");
    expect(labels(requests)).toEqual(["decision.routing", "commander"]);
    // No late dispatch or publication after the stop.
    expect(events.some((event) => event.type === "tool_result" && event.result.action === "environment.platform")).toBe(false);
    expect(finalDeltas(events)).not.toContain("platform is");
    finish("cancellation", "cancellation during a model round", requests, [`final turn status: ${status?.stop ?? "none"}`]);
  });

  function getCommanderSteps(registry: CapabilityRegistry): Array<{
    wfId: string;
    stepId: string;
    policy: InvocationPolicy;
  }> {
    const wfRegistry = createWorkflowRegistry();
    const result: Array<{ wfId: string; stepId: string; policy: InvocationPolicy }> = [];
    for (const card of wfRegistry.cards()) {
      const wf = wfRegistry.get(card.id, card.version);
      for (const step of wf.steps) {
        if (step.type === "agent" && step.agentId === "commander") {
          const resolved = resolveCTS({
            invocationId: `${wf.id}.${step.id}`,
            agentId: "commander",
            workflow: wf.context,
            step: step.context,
            capabilities: step.capabilities,
            sources: [],
            ceiling: {
              modules: registry
                .nodes()
                .filter((n) => !n.id.includes("."))
                .map((n) => n.id),
              actions: [],
            },
          });
          result.push({ wfId: wf.id, stepId: step.id, policy: resolved.policy });
        }
      }
    }
    const compatCts = resolveCTS({
      invocationId: "compat.compat",
      agentId: "commander",
      capabilities: { mode: "replace", actions: [...COMPATIBILITY_READ_ACTIONS] },
      sources: [],
      ceiling: {
        modules: [],
        actions: [...COMPATIBILITY_READ_ACTIONS],
      },
    });
    result.push({ wfId: "compat", stepId: "compat", policy: compatCts.policy });
    return result;
  }

  function collectVisibleNonCategoryIds(registry: CapabilityRegistry): string[] {
    const ids: string[] = [];
    function recurse(category?: string): void {
      const res = registry.list(category);
      if (!res || !res.children) return;
      for (const child of res.children) {
        if (child.kind === "category") {
          recurse(child.id);
        } else {
          ids.push(child.id);
        }
      }
    }
    recurse(undefined);
    return ids;
  }

  it("discovery samples", async () => {
    ensureOutputDirs();
    const { registry } = setup();
    const steps = getCommanderSteps(registry);
    const queries = ["projects", "list files", "web search", "obsidian note", "help", "cli"];
    const normalizer = getNormalizer();

    for (const { wfId, stepId, policy } of steps) {
      const lines: string[] = [`# ${wfId}.${stepId} Discovery Samples`, ""];

      // 1. capabilities.list {}
      const listResult = await dispatchModelTool(
        registry,
        "capabilities.list",
        {},
        {
          actor: "model",
          threadId: "thread",
          invocation: policy,
        },
      );
      lines.push("## capabilities.list {}");
      lines.push("```json");
      lines.push(normalizer(JSON.stringify(listResult, null, 2)));
      lines.push("```");
      lines.push("");

      // 2. capabilities.search queries
      for (const q of queries) {
        const searchResult = await dispatchModelTool(
          registry,
          "capabilities.search",
          { query: q },
          {
            actor: "model",
            threadId: "thread",
            invocation: policy,
          },
        );
        lines.push(`## capabilities.search "${q}"`);
        lines.push("```json");
        lines.push(normalizer(JSON.stringify(searchResult, null, 2)));
        lines.push("```");
        lines.push("");
      }

      // 3. capabilities.describe with first 8 visible ids
      const visibleIds = withInvocation(policy, () => collectVisibleNonCategoryIds(registry));
      const first8 = visibleIds.slice(0, 8);
      const describeResult = await dispatchModelTool(
        registry,
        "capabilities.describe",
        { ids: first8 },
        {
          actor: "model",
          threadId: "thread",
          invocation: policy,
        },
      );
      lines.push(`## capabilities.describe (${first8.length} ids: ${first8.join(", ")})`);
      lines.push("```json");
      lines.push(normalizer(JSON.stringify(describeResult, null, 2)));
      lines.push("```");
      lines.push("");

      const filename = `${wfId}.${stepId}.md`;
      writeFileSync(join(outDir, "discovery", filename), lines.join("\n"), "utf8");
    }
  });

  it("command matrix", async () => {
    ensureOutputDirs();
    const { registry } = setup();
    const settingsData = aloCallSync({
      method: "settings.read",
      context: { actor: "ui", threadId: "alo-settings" },
    }) as {
      metadata: Array<{ id: string; requirements: string[]; effect: string; tags: string[] }>;
      nodes: Array<{ id: string; description: string; kind: string }>;
      defaults: Array<{ id: string; description: string }>;
      entries: Array<{
        id: string;
        kind: string;
        approval: string;
        syntax?: string;
        example?: Record<string, unknown>;
        description: string;
      }>;
    };

    const entries = settingsData.entries.filter((e) => e.kind !== "category");
    const metadataById = new Map(settingsData.metadata.map((m) => [m.id, m]));

    const steps = getCommanderSteps(registry);
    // Precompute listed IDs once per step rather than for every entry
    const stepListedIds = new Map<string, Set<string>>();
    for (const { stepId, policy } of steps) {
      const ids = withInvocation(policy, () => new Set(collectVisibleNonCategoryIds(registry)));
      stepListedIds.set(stepId, ids);
    }

    // As planning confirms, the step ids are: operate, save-new, read-existing, save-edit, move-note, rename-note, delete-note
    type StepVisibility = {
      listed: boolean;
      resolvable: boolean;
      admission: string;
    };

    type MatrixRow = {
      id: string;
      kind: string;
      classification: "supported" | "vault-prerequisite" | "human-only" | "disabled";
      approval: string;
      effect: string;
      requirements: string[];
      description: string;
      steps: Record<string, StepVisibility>;
      flags: string[];
    };

    const rows: MatrixRow[] = [];

    for (const entry of entries) {
      const meta = metadataById.get(entry.id);
      const rowSteps: Record<string, StepVisibility> = {};
      let exampleInvalid = false;
      let listedVsResolvableMismatch = false;

      for (const { stepId, policy } of steps) {
        const listedIds = stepListedIds.get(stepId)!;
        const isListed = listedIds.has(entry.id);
        const isResolvable = withInvocation(policy, () => registry.resolve(entry.id).ok === true);

        if (isListed !== isResolvable) {
          listedVsResolvableMismatch = true;
        }

        let admissionCode = "–";
        if (isListed || isResolvable) {
          try {
            const admRes = aloCallSync({
              method: "catalog",
              args: { operation: "admit", name: entry.id, args: entry.example ?? {} },
              context: aloContext({ actor: "model", threadId: "thread", invocation: policy }),
            }) as { ok?: boolean; result?: { code?: string } };

            if (admRes?.ok === true) {
              admissionCode = "ok";
            } else {
              admissionCode = admRes?.result?.code ?? "error";
            }
          } catch (err: unknown) {
            admissionCode = err instanceof Error ? err.message : "error";
          }

          if (admissionCode === "invalid_args") {
            exampleInvalid = true;
          }
        }

        rowSteps[stepId] = {
          listed: isListed,
          resolvable: isResolvable,
          admission: admissionCode,
        };
      }

      let classification: MatrixRow["classification"] = "supported";
      if (entry.id === "obsidian.help" || entry.id === "obsidian.cli") {
        classification = "human-only";
      } else if (entry.id.startsWith("obsidian.")) {
        classification = "vault-prerequisite";
      }

      const flags: string[] = [];
      if (/\bCLI\b|argv|passthrough|stdout/i.test(entry.description ?? "")) {
        flags.push("mentions-CLI");
      }
      if ((entry.description ?? "").includes("not_supported")) {
        flags.push("says-not_supported");
      }
      if (exampleInvalid) {
        flags.push("example-invalid");
      }
      if (listedVsResolvableMismatch) {
        flags.push("listed≠resolvable");
      }

      if (classification === "human-only") {
        for (const { stepId } of steps) {
          const s = rowSteps[stepId]!;
          if (s.listed || s.resolvable) {
            flags.push("human-only-exposed");
            expect.fail(`Human-only command ${entry.id} is exposed in step ${stepId}`);
          }
        }
      }
      if (exampleInvalid) {
        expect.fail(`Command ${entry.id} has invalid example args`);
      }
      if (listedVsResolvableMismatch) {
        expect.fail(`Command ${entry.id} has listed !== resolvable mismatch`);
      }

      rows.push({
        id: entry.id,
        kind: entry.kind,
        classification,
        approval: entry.approval ?? "none",
        effect: meta?.effect ?? "none",
        requirements: meta?.requirements ?? [],
        description: entry.description ?? "",
        steps: rowSteps,
        flags,
      });
    }

    // Sort rows alphabetically by id
    rows.sort((a, b) => a.id.localeCompare(b.id));

    // Write command-matrix.json
    writeFileSync(join(outDir, "command-matrix.json"), JSON.stringify(rows, null, 2), "utf8");

    // Build Markdown table
    const stepHeaders = steps.map((s) => s.stepId);
    const mdLines: string[] = [
      "# Agent Command Matrix",
      "",
      `| id | kind | classification | approval | effect | requirements | ${stepHeaders.join(" | ")} | example admission | flags |`,
      `| --- | --- | --- | --- | --- | --- | ${stepHeaders.map(() => "---").join(" | ")} | --- | --- |`,
    ];

    for (const row of rows) {
      const stepCols = stepHeaders.map((stepId) => {
        const s = row.steps[stepId];
        if (!s) return "–";
        if (s.listed) return "L";
        if (s.resolvable) return "R";
        return "–";
      });

      const admissions: string[] = [];
      for (const stepId of stepHeaders) {
        const s = row.steps[stepId];
        if (s && s.admission !== "–") {
          admissions.push(`${stepId}:${s.admission}`);
        }
      }
      const admCol = admissions.length > 0 ? admissions.join(", ") : "–";
      const reqCol = row.requirements.length > 0 ? row.requirements.join(", ") : "–";
      const flagsCol = row.flags.length > 0 ? row.flags.join(", ") : "–";

      mdLines.push(
        `| ${row.id} | ${row.kind} | ${row.classification} | ${row.approval} | ${row.effect} | ${reqCol} | ${stepCols.join(" | ")} | ${admCol} | ${flagsCol} |`,
      );
    }

    mdLines.push("");
    writeFileSync(join(outDir, "command-matrix.md"), mdLines.join("\n"), "utf8");
  });

  afterAll(() => {
    if (!outDir) return;
    ensureOutputDirs();
    writeFileSync(join(outDir, "capture-index.json"), JSON.stringify(captureIndex, null, 2), "utf8");
    const files: Record<string, string> = {};
    const walk = (directory: string): void => {
      for (const name of readdirSync(directory).sort()) {
        const full = join(directory, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name !== "summary.json")
          files[full.slice(outDir.length + 1).replaceAll("\\", "/")] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    };
    walk(outDir);
    writeFileSync(
      join(outDir, "summary.json"),
      JSON.stringify(
        {
          scenarios: [...new Set(captureIndex.map((entry) => entry.scenario))].length,
          captures: captureIndex.length,
          files,
        },
        null,
        2,
      ),
      "utf8",
    );
  });
});

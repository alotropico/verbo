/**
 * Runs one real-model acceptance case through the production path: real controller → workflow runner →
 * prepared invocations (the configured Ollama model) → real registry/bridge → Alo child → owner receipts →
 * final publication, against an isolated Alo profile and temporary folders/vault. Semantic expectations
 * (actions, approvals with zero effects before the decision, disk effects, launches, reply) are evaluated
 * here; nothing is inferred from a model's own claims.
 */
import { vi } from "vitest";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatEvent } from "../../shared/chat-ipc";
import type { ChatSettings } from "../../shared/config";
import type { ActionResult } from "../../shared/action-contract";
import type { ModelCase } from "../acceptance/model-cases";
import { aloCallSync, startAloBridge, stopAloBridge } from "../alo/client";
import { settleAloApproval } from "../alo/data-client";
import { createCaseEnv, type CaseEnv } from "../capabilities/coverage-cases";
import { loadThreadHistory } from "../db/history";
import { createWorkflowExecutionStore } from "../db/workflow-executions";
import { createAssetStore } from "../files/asset-store";
import { ollamaRequestGate } from "../runtime/ollama-gate";
import { generateInitialThreadTitle } from "../services/thread-title";
import { createRequestGate } from "../runtime/request-gate";
import { createTurnController } from "../runtime/controller";
import { createTurnDispatcher } from "../runtime/turn-dispatcher";
import { runWorkflowTurn } from "../runtime/workflow-runner";
import { repeatsAnsweredQuestion } from "../runtime/workflow-outcome";
import { createWebBindingResolver } from "../web/binding";
import { createWebClient } from "../web/client";
import { getDefaultWebSettings } from "../../shared/web-settings";
import { traceModelResponse } from "./model-response-trace";

export type ModelCaseResult = {
  id: string;
  passed: boolean;
  failures: string[];
  actions: string[];
  /** Every dispatched command result (action, status, code, summary) for diagnosis. */
  toolResults?: { action: string; status: string; code?: string; summary: string; receiptId?: string }[];
  continuation?: {
    executionId: string;
    question: unknown;
    sameExecution: boolean;
    originalRequestRetained: boolean;
  };
  finalText: string;
  /** All prior replies remain diagnostic evidence; only the latest reply satisfies final publication assertions. */
  conversationText?: string;
  executionStatus?: string;
  /** Terminal step result of the execution (code/summary) for diagnosis. */
  stepResult?: unknown;
  workflow?: string;
  approvals: number;
  approvalSettlements?: string[];
  launches: number;
  corrections?: number;
  latencyMs: number;
  error?: string;
};

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[full.slice(root.length)] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((part: { text?: string }) => part?.text ?? "").join("") : typeof content === "string" ? content : "";

export async function runModelCase(
  modelCase: ModelCase,
  options: {
    configured: ChatSettings;
    directory?: string;
    /** Match desktop preload, but count process startup inside the measured interval. */
    preloadAlo?: boolean;
    /** Race desktop title generation against admission on the shared foreground queue. */
    inspectTitle?: (title: string) => void;
    /** Observe a completed fixture turn before cleanup, excluding profile and vault setup. */
    inspectTurn?: (vault: string, elapsedMs: number, events: readonly ChatEvent[]) => void;
    followUp?: string;
    environment?: Parameters<typeof runWorkflowTurn>[0]["environment"];
    webFixture?: Parameters<CaseEnv["webHost"]>[0];
    webEngines?: import("../../shared/web").EngineId[];
  },
): Promise<ModelCaseResult> {
  const started = performance.now();
  const failures: string[] = [];
  const actions: string[] = [];
  let approvals = 0;
  const approvalSettlements: string[] = [];
  const profileDirectory = mkdtempSync(join(realpathSync(options.directory ?? tmpdir()), "verbo-model-case-"));
  const previousProfile = process.env.VERBO_ALO_PROFILE;
  vi.stubEnv("VERBO_ALO_PROFILE", join(profileDirectory, "alo.sqlite"));
  const env: CaseEnv = createCaseEnv(`model-${modelCase.id}`);
  // Optional wire trace for diagnosing a live-model failure: VERBO_MODEL_TRACE=<file> appends one line per chat request.
  const trace = process.env.VERBO_MODEL_TRACE;
  const originalFetch = globalThis.fetch;
  if (trace)
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const started = performance.now();
      const response = await originalFetch(url, init);
      if (String(url).endsWith("/api/chat")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: { role: string; content: string }[];
          tools?: unknown[];
          format?: unknown;
          think?: boolean;
        };
        appendFileSync(
          trace,
          JSON.stringify({
            case: modelCase.id,
            status: response.status,
            tools: body.tools?.length ?? 0,
            format: body.format !== undefined,
            think: body.think,
            system: body.messages?.[0]?.content.slice(-160),
            last: body.messages?.at(-1)?.content.slice(0, 200),
          }) + String.fromCharCode(10),
        );
      }
      return String(url) === "http://127.0.0.1:11434/api/chat"
        ? traceModelResponse(response, { file: trace, caseId: modelCase.id, profile: profileDirectory, started })
        : response;
    }) as typeof fetch;
  const hosts: { stop: () => Promise<void> }[] = [];
  const events: ChatEvent[] = [];
  let executionStatus: string | undefined;
  let stepResult: unknown;
  let workflow: string | undefined;
  try {
    const needsScope =
      !!modelCase.fixture.scope ||
      !!modelCase.fixture.scopeBase64 ||
      !!modelCase.fixture.manyFiles ||
      !!modelCase.expect.files?.some((file) => file.root === "scope");
    if (needsScope) env.registerScope();
    for (const [name, content] of Object.entries(modelCase.fixture.scope ?? {})) {
      mkdirSync(dirname(join(env.scopeDir, name)), { recursive: true });
      writeFileSync(join(env.scopeDir, name), content);
    }
    for (const [name, base64] of Object.entries(modelCase.fixture.scopeBase64 ?? {}))
      writeFileSync(join(env.scopeDir, name), Buffer.from(base64, "base64"));
    for (let index = 0; index < (modelCase.fixture.manyFiles ?? 0); index++)
      writeFileSync(join(env.scopeDir, `file-${String(index).padStart(3, "0")}.txt`), `${index}`);
    if (modelCase.fixture.vault) {
      env.registerVault();
      for (const [name, content] of Object.entries(modelCase.fixture.vault)) {
        mkdirSync(dirname(join(env.vaultDir, name)), { recursive: true });
        writeFileSync(join(env.vaultDir, name), content);
      }
    }
    if (modelCase.fixture.applications) env.registerApplications();
    if (modelCase.fixture.project) {
      writeFileSync(join(env.projectDir, "package.json"), JSON.stringify({ name: "watcher" }));
      env.registerProject();
    }
    if (modelCase.fixture.ags) {
      env.registerAgs();
      if (modelCase.expect.actions?.includes("ags.check") && process.platform === "win32") {
        const executable = join(env.directory, "ags.cmd");
        writeFileSync(executable, `@echo off\r\necho ran>>"${join(env.directory, "ags-ran.txt")}"\r\n`);
        const saved = aloCallSync({
          method: "settings.ags-check.save",
          context: { actor: "ui", threadId: "model-case-setup" },
          args: { path: executable },
        }) as { ok?: boolean };
        if (!saved.ok) failures.push("could not register the AGS check executable");
      }
    }
    // Web: a ready service (real Python host) or an explicitly stopped one.
    let resolveWebBinding: Parameters<typeof runWorkflowTurn>[0]["resolveWebBinding"];
    if (modelCase.fixture.web) {
      const stopped = modelCase.fixture.web === "stopped";
      const host = stopped ? undefined : await env.webHost(options.webFixture);
      if (host) hosts.push(host);
      resolveWebBinding = createWebBindingResolver({
        ensureWeb: async () => ({
          name: "web",
          state: stopped ? "stopped" : "ready",
          owned: !stopped,
          reused: false,
          identity: "verbo-web",
          pid: null,
          error: null,
          suppressed: stopped,
          detail: stopped ? "Web search is stopped." : "Web search service started.",
        }),
        status: (signal) =>
          createWebClient({ baseUrl: host!.baseUrl, token: host!.token, getSettings: () => getDefaultWebSettings() as never }).status(
            signal,
          ),
        loadSettings: () => ({ ...getDefaultWebSettings(), engines: options.webEngines ?? ["duckduckgo"] }),
        tokenPath: () => host?.tokenPath ?? "",
        baseUrl: host?.baseUrl,
      });
    }

    const roots = [env.scopeDir, env.vaultDir, env.projectDir];
    let before = roots.map(snapshot);
    const launchLines = (): number =>
      existsSync(env.marker) ? readFileSync(env.marker, "utf8").trim().split("\n").filter(Boolean).length : 0;
    const assets = createAssetStore(env.database, join(env.directory, "assets"));
    const gate = options.inspectTitle ? ollamaRequestGate : createRequestGate();
    const controller = createTurnController({
      database: env.database,
      dispatcher: createTurnDispatcher(env.database),
      retryDelays: [],
      work: (input) =>
        runWorkflowTurn({
          ...input,
          database: env.database,
          settings: options.configured,
          environment: options.environment,
          assets,
          registry: env.registry,
          gate,
          resolveWebBinding,
          awaitDecision: async (result: ActionResult): Promise<ActionResult> => {
            approvals += 1;
            const changed = roots.some((root, index) => JSON.stringify(snapshot(root)) !== JSON.stringify(before[index]));
            if (changed) failures.push("an effect was applied before the approval decision");
            if (launchLines() > 0) failures.push("an application launched before the approval decision");
            const settled = env.approve(result.operationId!, modelCase.expect.approval?.decision ?? "deny");
            settleAloApproval(env.database, result.operationId!, settled);
            approvalSettlements.push(`${settled.action}:${settled.status}${settled.code ? `:${settled.code}` : ""}`);
            return settled;
          },
        }),
    });
    const send = async (
      text: string,
      extra: { branchAnchor?: string; userMessageId: string; assistantMessageId: string },
    ): Promise<void> => {
      const submitted = performance.now();
      const title = options.inspectTitle && !extra.branchAnchor
        ? generateInitialThreadTitle("coverage-thread", [{ role: "user", content: text }], options.configured)
        : undefined;
      if (options.preloadAlo) startAloBridge();
      await controller.admitTurn(
        { threadId: "coverage-thread", source: "typed", admission: "immediate", text, attachmentIds: [], ...extra },
        (event) => events.push(event),
      ).completion;
      if (modelCase.fixture.vault) options.inspectTurn?.(env.vaultDir, performance.now() - submitted, events);
      if (title) options.inspectTitle?.(await title);
    };
    await send(modelCase.request, { userMessageId: "user-one", assistantMessageId: "assistant-one" });
    const store = createWorkflowExecutionStore(env.database);
    let execution = store.list("coverage-thread")[0];
    let answeredQuestion: string | undefined;
    let continuation: ModelCaseResult["continuation"];
    if (options.followUp && execution?.status === "completed") {
      // Approval for the next turn must compare against the last completed turn.
      before = roots.map(snapshot);
      await send(options.followUp, { branchAnchor: "assistant-one", userMessageId: "user-two", assistantMessageId: "assistant-two" });
      execution = store.list("coverage-thread")[0];
    } else if (modelCase.behaviorClass === "continuation" || options.followUp) {
      if (execution?.status !== "awaiting_input") failures.push(`continuation case did not pause for input (status ${execution?.status})`);
      else {
        answeredQuestion = execution.question?.text;
        const pending = execution;
        if (!pending.question?.required || (!options.followUp && pending.question.expected.type !== "boolean"))
          failures.push("continuation did not request the required yes/no answer");
        if (options.followUp && roots.some((root, index) => JSON.stringify(snapshot(root)) !== JSON.stringify(before[index])))
          failures.push("a file effect occurred before the configuration answer");
        await send(options.followUp ?? "yes", {
          branchAnchor: "assistant-one",
          userMessageId: "user-two",
          assistantMessageId: "assistant-two",
        });
        const resumed = store.list("coverage-thread")[0];
        continuation = {
          executionId: pending.id,
          question: pending.question,
          sameExecution: resumed?.id === pending.id,
          originalRequestRetained:
            resumed?.requestMessageId === pending.requestMessageId &&
            textOf(
              loadThreadHistory(env.database, "coverage-thread").messages.find((item) => item.message.id === resumed?.requestMessageId)
                ?.message.content,
            ) === modelCase.request,
        };
        if (!continuation.sameExecution) failures.push("continuation started another execution");
        if (!continuation.originalRequestRetained) failures.push("continuation lost the original request");
      }
      execution = store.list("coverage-thread")[0];
    }
    executionStatus = execution?.status;
    stepResult = execution?.checkpoint.result;
    workflow = execution?.workflowId;

    const commandEvents = events.flatMap((event) =>
      (event.type === "tool_result" || event.type === "approval") &&
      (event.name === "actions.invoke" ||
        (event.name === "capabilities.search" && ["web.search", "web.next", "files.search", "files.next"].includes(event.result.action)))
        ? [event]
        : [],
    );
    for (const event of commandEvents) if (event.result.action) actions.push(event.result.action);
    const toolResults = commandEvents.flatMap((event) =>
      event.type === "tool_result"
        ? [
            {
              action: event.result.action,
              status: event.result.status,
              code: event.result.code,
              summary: event.result.summary.slice(0, 240),
              receiptId: event.result.receiptId,
            },
          ]
        : [],
    );
    const assistantTexts = loadThreadHistory(env.database, "coverage-thread")
      .messages.filter((item) => item.message.role === "assistant")
      .map((item) => textOf(item.message.content));
    const finalText = assistantTexts.at(-1) ?? "";
    if (answeredQuestion && execution?.status === "completed" && repeatsAnsweredQuestion(finalText, answeredQuestion))
      failures.push("the final reply asks the already answered continuation question again");
    const expect = modelCase.expect;
    for (const action of expect.actions ?? []) if (!actions.includes(action)) failures.push(`action not dispatched: ${action}`);
    if (expect.actionsAnyOf && !expect.actionsAnyOf.some((action) => actions.includes(action)))
      failures.push(`none of ${expect.actionsAnyOf.join(", ")} was dispatched`);
    for (const action of expect.forbiddenActions ?? [])
      if (actions.includes(action)) failures.push(`forbidden action dispatched: ${action}`);
    if (expect.approval && approvals === 0) failures.push("no approval was requested");
    if (!expect.approval && approvals > 0) failures.push("an unexpected approval was requested");
    if (expect.workflow && workflow !== expect.workflow) failures.push(`routed to ${workflow}, expected ${expect.workflow}`);
    if (!expect.states?.length || !expect.states.some((state) => state === executionStatus))
      failures.push(
        `execution ended ${executionStatus ?? "without state"}, expected ${(expect.states ?? []).join(" or ") || "an explicit expected state"}`,
      );
    if (expect.stepCode) {
      const actual = stepResult && typeof stepResult === "object" && "code" in stepResult ? stepResult.code : undefined;
      if (actual !== expect.stepCode) failures.push(`terminal step code ${String(actual ?? "missing")}, expected ${expect.stepCode}`);
    }
    for (const file of expect.files ?? []) {
      const path = join(file.root === "scope" ? env.scopeDir : env.vaultDir, file.path);
      if (file.absent) {
        if (existsSync(path)) failures.push(`file should be absent: ${file.path}`);
      } else if (!existsSync(path)) failures.push(`file missing: ${file.path}`);
      else if (file.content !== undefined && readFileSync(path, "utf8") !== file.content)
        failures.push(`file content differs: ${file.path}`);
      else if (file.contentNot !== undefined && readFileSync(path, "utf8") === file.contentNot)
        failures.push(`file was not changed: ${file.path}`);
    }
    if (expect.launches !== undefined) {
      const deadline = Date.now() + 8000;
      while (launchLines() < expect.launches && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      if (launchLines() !== expect.launches) failures.push(`launches ${launchLines()}, expected ${expect.launches}`);
    }
    for (const needle of expect.reply ?? [])
      if (!finalText.toLowerCase().includes(needle.toLowerCase())) failures.push(`reply lacks: ${needle}`);
    if (expect.replyAnyOf && !expect.replyAnyOf.some((needle) => finalText.toLowerCase().includes(needle.toLowerCase())))
      failures.push(`reply lacks one of: ${expect.replyAnyOf.join(", ")}`);
    for (const needle of expect.replyForbidden ?? [])
      if (finalText.toLowerCase().includes(needle.toLowerCase())) failures.push(`reply contains forbidden: ${needle}`);
    if (!finalText.trim()) failures.push("no final reply was published");
    return {
      id: modelCase.id,
      passed: failures.length === 0,
      failures,
      actions,
      toolResults,
      ...(continuation ? { continuation } : {}),
      finalText,
      conversationText: assistantTexts.join("\n"),
      executionStatus,
      stepResult,
      workflow,
      approvals,
      approvalSettlements,
      launches: launchLines(),
      latencyMs: performance.now() - started,
    };
  } catch (error) {
    return {
      id: modelCase.id,
      passed: false,
      failures: [...failures, `exception: ${String(error)}`],
      actions,
      finalText: "",
      executionStatus,
      workflow,
      approvals,
      launches: 0,
      latencyMs: performance.now() - started,
      error: String(error),
    };
  } finally {
    try {
      await Promise.all(hosts.map((host) => host.stop()));
      if (options.preloadAlo) await stopAloBridge();
      await env.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      // Restore only this runner's profile override; the suite-wide Alo runtime stubs must stay in place.
      if (previousProfile === undefined) vi.unstubAllEnvs();
      else vi.stubEnv("VERBO_ALO_PROFILE", previousProfile);
    }
  }
}

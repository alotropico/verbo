import { rolePrompt } from "../role-prompts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pendingQuestionSchema, validQuestionAnswer } from "../../../shared/workflows";
import { resolveCTS } from "../cts";
import { localDecisionSchema } from "../decision";
import { commanderOutputSchema, writerBodySchema } from "../../workflows/schemas";
import { presentationSchema, verifiedWebUrls } from "../../runtime/workflow-outcome";
import { presentationInstruction } from "../text/presentation";
import { createInvocationPolicy, permitsCommand, withInvocation } from "../policy";
import { projectRoleMemory, projectResponderHistory, MAX_ROLE_MEMORY_TOKENS } from "./memory-projector";
import { attachMemory, boundGrounding, boundReferences, pickKeys, projectEvidence, MEMORY_NOTES_LABEL } from "./task-projection";
import type { PreparedPackage, PreparationRequest } from "./contracts";
import { validateCompatibilityActions } from "./compatibility-surface";
import { routingOutputSchema } from "./routing-output";
import { receiptRuntimeFacts } from "./runtime-facts";
import { closingSelectionSchema } from "../../runtime/prelimit-closing";
import { verifiesQuestionRead } from "./read-question";
import { groundInvocation } from "./environment";

const WRITER_KEYS = ["request", "target", "source", "sourceRef", "revision", "path", "notePolicy"] as const;
const COMMANDER_KEYS = [...WRITER_KEYS, "body", "contentRef", "operation", "answer"] as const;

const describeSources = (
  sources: ReadonlyArray<{ id: string; kind: string; audience: string[] }> | undefined,
): PreparedPackage["sources"] => sources?.map((s) => ({ id: s.id, kind: s.kind, audience: s.audience })) ?? [];

export function prepareInvocation(req: PreparationRequest): PreparedPackage {
  const prepared = prepareRoleInvocation(req);
  const findings = prepared.task && typeof prepared.task === "object" && "findings" in prepared.task ? prepared.task.findings : undefined;
  const hasQuestion =
    prepared.task && typeof prepared.task === "object" && "question" in prepared.task && prepared.task.question !== undefined;
  const urls =
    !hasQuestion && (req.purpose === "responder" || req.purpose === "conversational") && Array.isArray(findings)
      ? verifiedWebUrls(findings.filter((finding): finding is string => typeof finding === "string")).slice(0, 4)
      : [];
  if (!urls.length || !prepared.outputJsonSchema) return groundInvocation(prepared, req);
  const field = req.purpose === "responder" ? "text" : "body";
  const properties = prepared.outputJsonSchema.properties as Record<string, Record<string, unknown>>;
  const pattern = `[\\s\\S]*(?:${urls.map((url) => url.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})[\\s\\S]*`;
  // Guide the provider's constrained decoder; the controller's full URL check stays authoritative.
  return groundInvocation(
    {
      ...prepared,
      instructions: `${prepared.instructions}\nInclude a Markdown source link using at least one of these exact verified URLs: ${JSON.stringify(urls)}.`,
      outputJsonSchema: { ...prepared.outputJsonSchema, properties: { ...properties, [field]: { ...properties[field], pattern } } },
    },
    req,
  );
}

function prepareRoleInvocation(req: PreparationRequest): PreparedPackage {
  const invocationId = req.invocationId ?? randomUUID();

  switch (req.purpose) {
    case "routing": {
      const outputSchema = routingOutputSchema(req);
      const cts = resolveCTS({
        invocationId,
        agentId: "decision",
        ceiling: { modules: [], actions: [] },
        sources: [
          {
            id: "routing",
            kind: "instructions",
            audience: ["decision"],
            text: rolePrompt("routing"),
          },
          ...(req.sources ?? []),
        ],
      });

      const routingMemory = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);
      const vaultCount = req.inventory.folders.filter((f) => f.kind === "obsidian").length;
      const soleVault = vaultCount === 1 ? req.inventory.folders.find((f) => f.kind === "obsidian")!.aliases[0] : null;

      const task = {
        request: req.request,
        registeredCommands: req.registeredCommands ?? [],
        contentRefs: boundReferences(req.contentRefs).refs,
        workflows: req.workflows,
        folders: req.inventory.folders,
        inventoryTruncated: req.inventory.truncated,
        registeredProjects: req.projects
          ? {
              candidates: req.projects.candidates,
              totalAvailable: req.projects.totalAvailable,
              omittedCount: req.projects.omittedCount,
              complete: req.projects.complete,
              ambiguousAliases: req.projects.ambiguousAliases,
              sourceVersion: req.projects.sourceVersion,
            }
          : { unavailable: req.projectsUnavailable ?? "not_read" },
        vaultSelection: {
          count: vaultCount,
          soleVaultAlias: soleVault,
        },
        pending: req.pending.map(({ id, workflowId, definitionVersion, revision, status, question, reason }) => ({
          id,
          workflowId,
          definitionVersion,
          revision,
          status,
          question,
          reason,
        })),
        queuedInterruption: req.queuedInterruption,
        availability: {
          web: req.webAvailability ?? "absent",
        },
        ...(req.correction ? { correction: req.correction } : {}),
      };

      return {
        purpose: "routing",
        agentId: "decision",
        modelProfileId: "decision",
        instructions: cts.instructions,
        task: attachMemory(task, routingMemory),
        policy: cts.policy,
        outputSchema,
        outputJsonSchema: z.toJSONSchema(outputSchema) as Record<string, unknown>,
        history: [],
        sources: describeSources(req.sources),
        omissions: routingMemory.omittedCount > 0 ? { memory: routingMemory.omittedCount } : undefined,
      };
    }

    case "decision": {
      const schema = localDecisionSchema(req.choices);
      const cts = resolveCTS({
        invocationId,
        agentId: "decision",
        workflow: req.workflowContext,
        step: req.stepContext,
        ceiling: { modules: [], actions: [] },
        trustedInstructions: req.trustedInstructions,
        sources: req.sources ?? [],
        attribution: req.attribution,
      });
      const memory = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);

      return {
        purpose: "decision",
        agentId: "decision",
        modelProfileId: req.modelProfileId ?? "decision",
        instructions: cts.instructions,
        task: attachMemory(
          {
            request: req.request,
            choices: req.choices,
            ...(req.target ? { target: req.target } : {}),
            ...(req.correction ? { correction: req.correction } : {}),
          },
          memory,
        ),
        policy: cts.policy,
        outputSchema: schema,
        outputJsonSchema: z.toJSONSchema(schema) as Record<string, unknown>,
        history: [],
        sources: describeSources(req.sources),
        omissions: memory.omittedCount > 0 ? { memory: memory.omittedCount } : undefined,
      };
    }

    case "conversational": {
      const cts = resolveCTS({
        invocationId,
        agentId: "conversational",
        workflow: req.workflowContext,
        step: req.stepContext,
        ceiling: { modules: [], actions: [] },
        trustedInstructions: req.trustedInstructions,
        sources: req.sources ?? [],
        attribution: req.attribution,
      });
      const memory = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);
      const grounding = boundGrounding(req.findings);
      const references = boundReferences(req.contentRefs);
      const base = {
        request: req.request,
        ...(req.findings ? { findings: grounding.findings } : {}),
        ...(grounding.omitted > 0 ? { findingsOmitted: grounding.omitted } : {}),
        ...(req.receiptIds ? { receiptIds: req.receiptIds } : {}),
        ...(req.answers ? { answers: req.answers } : {}),
        ...(req.attachments ? { attachments: req.attachments } : {}),
      };

      return {
        purpose: "conversational",
        agentId: "conversational",
        modelProfileId: req.modelProfileId ?? "conversational",
        instructions: cts.instructions,
        task: attachMemory({ ...base, contentRefs: references.refs }, memory),
        // Automatic references are rendered against the history actually retained.
        renderValue: (history) => {
          const represented = new Set(history.map((message) => message.messageId));
          return attachMemory({ ...base, contentRefs: references.refs.filter((ref) => !represented.has(ref.messageId)) }, memory);
        },
        policy: cts.policy,
        outputSchema: writerBodySchema,
        outputJsonSchema: z.toJSONSchema(writerBodySchema) as Record<string, unknown>,
        history: req.history ?? [],
        images: req.images,
        sources: describeSources(req.sources),
        omissions: {
          ...(memory.omittedCount > 0 ? { memory: memory.omittedCount } : {}),
          ...(grounding.omitted > 0 ? { grounding: grounding.omitted } : {}),
          ...(references.omitted > 0 ? { references: references.omitted } : {}),
        },
      };
    }

    case "writer": {
      const sourceEdit = req.value && typeof req.value === "object" && "source" in req.value && typeof req.value.source === "string";
      const cts = resolveCTS({
        invocationId,
        agentId: "writer",
        workflow: req.workflowContext,
        step: req.stepContext,
        ceiling: { modules: [], actions: [] },
        trustedInstructions: sourceEdit
          ? [req.trustedInstructions, rolePrompt("sourceEdit")].filter(Boolean).join("\n\n")
          : [req.trustedInstructions, rolePrompt("literalWriting")].filter(Boolean).join("\n\n"),
        sources: req.sources ?? [],
        attribution: req.attribution,
      });
      const memory = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);
      const references = boundReferences(req.contentRefs);
      const task = attachMemory(
        {
          ...pickKeys(req.value, WRITER_KEYS),
          ...(references.refs.length ? { contentRefs: references.refs } : {}),
          ...(req.attachments ? { attachments: req.attachments } : {}),
        },
        memory,
      );

      return {
        purpose: "writer",
        agentId: "writer",
        modelProfileId: req.modelProfileId ?? "writer",
        instructions: cts.instructions,
        task,
        policy: cts.policy,
        outputSchema: writerBodySchema,
        outputJsonSchema: z.toJSONSchema(writerBodySchema) as Record<string, unknown>,
        history: req.history ?? [],
        images: req.images,
        sources: describeSources(req.sources),
        omissions: {
          ...(memory.omittedCount > 0 ? { memory: memory.omittedCount } : {}),
          ...(references.omitted > 0 ? { references: references.omitted } : {}),
        },
      };
    }

    case "commander": {
      const answeredQuestion =
        req.answeredQuestion &&
        req.answers &&
        Object.hasOwn(req.answers, req.answeredQuestion.binding) &&
        validQuestionAnswer(req.answeredQuestion, req.answers[req.answeredQuestion.binding])
          ? { text: req.answeredQuestion.text, binding: req.answeredQuestion.binding }
          : undefined;
      const cts = resolveCTS({
        invocationId,
        agentId: "commander",
        workflow: req.workflowContext,
        step: req.stepContext,
        capabilities: req.capabilities,
        ceiling: req.ceiling ?? {
          modules: ["environment", "files", "projects", "software", "ags", "memory"],
          actions: [],
        },
        trustedInstructions: answeredQuestion
          ? [req.trustedInstructions, rolePrompt("continuation")].filter(Boolean).join("\n\n")
          : req.trustedInstructions,
        sources: req.sources ?? [],
        attribution: req.attribution,
        ledger: req.ledger,
      });
      const memory = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);
      const references = boundReferences(req.contentRefs);
      const evidence = projectEvidence(req.receipts);
      const narrow = (grant: typeof cts.policy.allowed): typeof grant => ({
        modules: [],
        actions: (req.actionCeiling ?? []).filter(
          (action) => grant.actions.includes(action) || grant.modules.some((module) => action.startsWith(`${module}.`)),
        ),
      });
      const policy = req.actionCeiling
        ? createInvocationPolicy({ ...cts.policy, allowed: narrow(cts.policy.allowed), discoverable: narrow(cts.policy.discoverable) })
        : cts.policy;
      const outputSchema = req.outputSchema ?? commanderOutputSchema;
      let readVerified = Boolean(
        req.readQuestion && req.receipts?.some((receipt) => verifiesQuestionRead(req.readQuestion!.path, receipt.result, receipt.id)),
      );
      const questionContract = z.toJSONSchema(commanderOutputSchema.extend({ question: pendingQuestionSchema })) as Record<string, unknown>;
      const finishContract = z.toJSONSchema(commanderOutputSchema.omit({ question: true })) as Record<string, unknown>;
      const task = attachMemory(
        {
          ...pickKeys(req.value, COMMANDER_KEYS),
          ...(req.suggestedLookup && withInvocation(policy, () => permitsCommand("files.search") && permitsCommand("files.search", true))
            ? {
                suggestedLookup: {
                  name: "files.search",
                  args: { root: req.suggestedLookup.root, mode: "content", query: req.suggestedLookup.query },
                },
              }
            : {}),
          ...(req.commandCards
            ? {
                commandCards: withInvocation(policy, () =>
                  req
                    .commandCards!.filter(
                      (card) =>
                        !card.code &&
                        card.kind === "read" &&
                        card.syntax &&
                        card.syntax.length <= 1600 &&
                        permitsCommand(card.id) &&
                        permitsCommand(card.id, true),
                    )
                    .slice(0, 4)
                    .map((card) => ({
                      id: card.id,
                      kind: card.kind,
                      approval: card.approval,
                      description: card.description?.slice(0, 320),
                      syntax: card.syntax,
                      ...(card.example && JSON.stringify(card.example).length <= 1000 ? { example: card.example } : {}),
                    })),
                ),
              }
            : {}),
          ...(req.answers ? { answers: req.answers } : {}),
          ...(answeredQuestion ? { answeredQuestion } : {}),
          ...(req.receipts ? { completedReceipts: evidence.receipts } : {}),
          ...(evidence.omitted > 0 ? { completedReceiptsOmitted: evidence.omitted } : {}),
          ...(references.refs.length ? { contentRefs: references.refs } : {}),
          ...(req.attachments ? { attachments: req.attachments } : {}),
        },
        memory,
      );

      return {
        purpose: "commander",
        agentId: "commander",
        modelProfileId: req.modelProfileId ?? "commander",
        instructions: cts.instructions,
        task,
        policy,
        outputSchema,
        outputJsonSchema: z.toJSONSchema(outputSchema) as Record<string, unknown>,
        history: req.history ?? [],
        images: req.images,
        sources: describeSources(req.sources),
        omissions: {
          ...(memory.omittedCount > 0 ? { memory: memory.omittedCount } : {}),
          ...(evidence.omitted > 0 ? { receipts: evidence.omitted } : {}),
          ...(references.omitted > 0 ? { references: references.omitted } : {}),
        },
        renderValue: req.renderValue,
        finalization: req.readQuestion
          ? () =>
              readVerified && (!req.readQuestion!.answered || req.readQuestion!.finishAfterAnswer)
                ? req.readQuestion!.answered
                  ? finishContract
                  : questionContract
                : undefined
          : undefined,
        finalizationSchema: req.readQuestion ? questionContract : undefined,
        terminalOutput: (result) => {
          if (req.readQuestion && verifiesQuestionRead(req.readQuestion.path, result)) readVerified = true;
          return req.terminalOutput?.(result);
        },
        runtimeFacts: receiptRuntimeFacts(req.receipts),
      };
    }

    case "responder": {
      const cts = resolveCTS({
        invocationId,
        agentId: "writer",
        ceiling: { modules: [], actions: [] },
        trustedInstructions: [
          presentationInstruction(req.value, rolePrompt("responder"), {
            inventory: rolePrompt("projectInventory"),
            architecture: rolePrompt("processArchitecture"),
          }),
          req.trustedInstructions,
        ]
          .filter(Boolean)
          .join("\n\n"),
        sources: req.sources ?? [],
      });

      const memoryProj = projectRoleMemory(cts.dataSources, MAX_ROLE_MEMORY_TOKENS);
      const histProj = projectResponderHistory(req.history ?? []);
      const task =
        req.value && typeof req.value === "object" && !Array.isArray(req.value)
          ? {
              ...req.value,
              ...(memoryProj.notes.length > 0 ? { memoryNotes: memoryProj.notes } : {}),
              ...(memoryProj.omittedCount > 0 ? { memoryOmitted: memoryProj.omittedCount } : {}),
            }
          : req.value;

      return {
        purpose: "responder",
        agentId: "writer",
        modelProfileId: "responder",
        instructions: cts.instructions,
        task,
        policy: cts.policy,
        outputSchema: presentationSchema,
        outputJsonSchema: z.toJSONSchema(presentationSchema) as Record<string, unknown>,
        history: histProj.history,
        sources: describeSources(req.sources),
        omissions: {
          ...(memoryProj.omittedCount > 0 ? { memory: memoryProj.omittedCount } : {}),
          ...(histProj.omittedCount > 0 ? { history: histProj.omittedCount } : {}),
        },
      };
    }

    case "closing": {
      const cts = resolveCTS({
        invocationId,
        agentId: "writer",
        ceiling: { modules: [], actions: [] },
        sources: [],
        includeProfileInstructions: false,
        trustedInstructions: rolePrompt("closing"),
      });
      return {
        purpose: "closing",
        agentId: "writer",
        modelProfileId: "responder",
        instructions: cts.instructions,
        task: req.menu,
        policy: cts.policy,
        outputSchema: closingSelectionSchema,
        outputJsonSchema: z.toJSONSchema(closingSelectionSchema) as Record<string, unknown>,
        history: [],
        sources: [],
      };
    }

    case "repair": {
      const policy = createInvocationPolicy({
        id: invocationId,
        agentId: "commander",
        allowed: { modules: [], actions: [] },
        discoverable: { modules: [], actions: [] },
        exposed: false,
        forbidden: ["obsidian.cli", "shell", "powershell"],
      });

      const task = {
        task: req.task,
        receipts: req.results.slice(-10).map((result) => ({
          action: result.action,
          status: result.status,
          summary: result.summary.slice(0, 500),
          receiptId: result.receiptId,
          operationId: result.operationId,
          code: result.code,
        })),
        receiptsOmitted: Math.max(0, req.results.length - 10),
        invalidOutput: req.invalidOutput.slice(0, 8000),
        correction: req.correction,
      };

      return {
        purpose: "repair",
        agentId: "commander",
        modelProfileId: "commander",
        instructions: `${req.ctsInstructions}\nOutput contract:\n${JSON.stringify(req.outputJsonSchema)}`,
        task,
        policy,
        outputSchema: commanderOutputSchema,
        outputJsonSchema: req.outputJsonSchema,
        history: [],
        sources: [],
        omissions: {
          receipts: Math.max(0, req.results.length - 10),
        },
      };
    }

    case "compat": {
      const surface = validateCompatibilityActions(req.catalog);
      const cts = resolveCTS({
        invocationId,
        agentId: "commander",
        includeProfileInstructions: false,
        trustedInstructions: rolePrompt("compatibility"),
        ceiling: { modules: [], actions: [...surface.allowed] },
        capabilities: { mode: "limit", modules: [], actions: [...surface.allowed] },
        sources: req.sources ?? [],
        attribution: {
          executionId: invocationId,
          workflowId: "compat",
          definitionVersion: 1,
          stepId: "turn",
          stepRunId: invocationId,
          invocationId,
          agentId: "commander",
          modelProfileId: "commander",
        },
      });

      // Compatibility chat is free-form: notes ride along as a labeled data block after the user text.
      const compatMemory = projectRoleMemory(
        (req.sources ?? []).filter((source) => source.kind === "data" && source.audience.includes("commander")),
        MAX_ROLE_MEMORY_TOKENS,
      );
      const compatTask = compatMemory.notes.length
        ? `${req.userText}\n\n### ${MEMORY_NOTES_LABEL}\n${compatMemory.notes.map((note) => `- ${note}`).join("\n")}`
        : req.userText;

      return {
        purpose: "compat",
        agentId: "commander",
        modelProfileId: "commander",
        instructions: cts.instructions,
        task: compatTask,
        policy: cts.policy,
        outputSchema: z.unknown(),
        history: req.history ?? [],
        sources: cts.instructionSources.map((s) => ({ id: s.id, kind: s.kind, audience: s.audience })),
        omissions: {
          compatibilityActionsDenied: surface.denied.length,
          ...(compatMemory.omittedCount > 0 ? { memory: compatMemory.omittedCount } : {}),
        },
      };
    }
  }
}

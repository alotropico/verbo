import type { SearchDraft } from "./routing-output";
import type { z } from "zod";
import type { AgentId, PendingQuestion, WorkflowAttribution } from "../../../shared/workflows";
import type { ActionResult } from "../../../shared/action-contract";
import type { CapabilityGrant, InvocationPolicy } from "../policy";
import type { CapabilityPatch, ContextPatch } from "../../workflows/definition";
import type { ContextMessage } from "../../runtime/context-builder";
import type { ExecutionSummary } from "../../../shared/workflows";
import type { ContextSource } from "../cts";
import type { CommandMetadata } from "../../../shared/command-metadata";
import type { ReceiptEvidence, ReferenceExcerpt } from "./task-projection";
import type { RuntimeFact } from "./runtime-facts";
import type { ClosingTask } from "../../runtime/prelimit-closing";
import type { DescribeResult } from "../../capabilities/registry";

export type PreparationPurpose =
  "routing" | "decision" | "conversational" | "writer" | "commander" | "responder" | "repair" | "closing" | "compat";

export type RoutingPreparationRequest = {
  purpose: "routing";
  allowDraft?: boolean;
  singleImage?: boolean;
  webContext?: { previousQuestion?: string };
  localSubject?: string;
  namesProject?: boolean;
  request: string;
  pending: ExecutionSummary[];
  queuedInterruption: boolean;
  invocationId?: string;
  correction?: string;
};

export type DecisionPreparationRequest = {
  purpose: "decision";
  modelProfileId?: string;
  attribution?: WorkflowAttribution;
  request: string;
  target?: string | null;
  choices: readonly (string | boolean)[];
  correction?: string;
  workflowContext?: ContextPatch;
  stepContext?: ContextPatch;
  trustedInstructions?: string;
  sources?: ContextSource[];
  invocationId?: string;
};

export type ConversationalPreparationRequest = {
  concept?: boolean;
  purpose: "conversational";
  modelProfileId?: string;
  attribution?: WorkflowAttribution;
  request: string;
  findings?: string[];
  receiptIds?: string[];
  answers?: Record<string, unknown>;
  contentRefs?: ReferenceExcerpt[];
  attachments?: string;
  history?: ContextMessage[];
  images?: string[];
  workflowContext?: ContextPatch;
  stepContext?: ContextPatch;
  trustedInstructions?: string;
  sources?: ContextSource[];
  invocationId?: string;
};

export type WriterPreparationRequest = {
  purpose: "writer";
  sectionEdit?: import("../../runtime/note-creation").SectionEdit;
  reminder?: boolean;
  modelProfileId?: string;
  attribution?: WorkflowAttribution;
  value: unknown;
  contentRefs?: ReferenceExcerpt[];
  attachments?: string;
  history?: ContextMessage[];
  images?: string[];
  workflowContext?: ContextPatch;
  stepContext?: ContextPatch;
  trustedInstructions?: string;
  sources?: ContextSource[];
  invocationId?: string;
};

export type CommanderPreparationRequest = {
  purpose: "commander";
  suggestedPair?: string;
  initialSearch?: SearchDraft;
  initialRead?: { name: string; args: Record<string, unknown> };
  localOnly?: boolean;
  checkHealth?: boolean;
  receiptFields?: string[];
  plan?: import("../../runtime/command-plan").CommandPlan;
  /** Set only by the host when the workflow has already resolved all arguments. */
  preparedCommand?: { name: string; args: Record<string, unknown> };
  /** Resolved by the host. Never copy an internal registration ID or physical path to the tool prompt. */
  selectedScope?: Pick<import("../../../shared/files").FileScopeRecord, "kind" | "alias"> & { projectCode?: { root: string; symbol?: string } };
  /** Main-owned registry descriptions; filtered against the final invocation policy before exposure. */
  commandCards?: DescribeResult["entries"];
  /** Bounded routing suggestion, using the backend-selected source root; never grants authority. */
  suggestedLookup?: { root: string; query: string };
  /** Main-recognized read/question phase. Answer settlement is validated by the workflow runner. */
  readQuestion?: { path: string; finishAfterAnswer: boolean; answered: boolean };
  modelProfileId?: string;
  attribution?: WorkflowAttribution;
  value: unknown;
  answers?: Record<string, unknown>;
  /** Saved question settled by the current validated reply; never sourced from task value/history. */
  answeredQuestion?: PendingQuestion;
  contentRefs?: ReferenceExcerpt[];
  attachments?: string;
  /** Owner receipts for this execution; projected to a bounded verified summary. */
  receipts?: ReceiptEvidence[];
  /** Declared step output contract (commander.output.v1 or lookup.output.v1). */
  outputSchema?: z.ZodTypeAny;
  history?: ContextMessage[];
  images?: string[];
  workflowContext?: ContextPatch;
  stepContext?: ContextPatch;
  capabilities?: CapabilityPatch;
  ceiling?: CapabilityGrant;
  /** Main-owned exact-action restriction, intersected after ordinary role/workflow admission. */
  actionCeiling?: readonly string[];
  trustedInstructions?: string;
  sources?: ContextSource[];
  invocationId?: string;
  ledger?: InvocationPolicy["ledger"];
  renderValue?: (history: readonly ContextMessage[]) => unknown;
  terminalOutput?: (result: ActionResult) => unknown;
};

export type ResponderPreparationRequest = {
  purpose: "responder";
  value: unknown;
  history?: ContextMessage[];
  sources?: ContextSource[];
  invocationId?: string;
  trustedInstructions?: string;
};

export type RepairPreparationRequest = {
  purpose: "repair";
  task: unknown;
  results: ActionResult[];
  invalidOutput: string;
  correction: string;
  ctsInstructions: string;
  outputJsonSchema: Record<string, unknown>;
  invocationId?: string;
};

export const COMPATIBILITY_READ_ACTIONS = [
  "environment.paths",
  "environment.platform",
  "projects.list",
  "projects.inspect",
  "projects.files",
  "files.scopes",
  "files.list",
  "files.next",
  "files.read",
  "files.stat",
  "files.hash",
  "software.list",
  "software.resolve",
  "ags.hosts",
  "ags.inspect",
  "memory.list",
  "memory.get",
] as const;

/** Active catalog facts used to validate the compatibility read allowlist. */
export type CompatibilityCatalog = {
  metadata: ReadonlyArray<Pick<CommandMetadata, "id" | "effect" | "execution">>;
  entries: ReadonlyArray<{ id: string; kind?: string; approval?: string }>;
};

export type CompatPreparationRequest = {
  purpose: "compat";
  /** Without catalog evidence the compatibility surface fails closed to plain chat (no actions). */
  catalog?: CompatibilityCatalog;
  userText: string;
  history?: ContextMessage[];
  memory?: unknown;
  invocationId?: string;
  sources?: ContextSource[];
};

export type PreparationRequest =
  | RoutingPreparationRequest
  | DecisionPreparationRequest
  | ConversationalPreparationRequest
  | WriterPreparationRequest
  | CommanderPreparationRequest
  | ResponderPreparationRequest
  | RepairPreparationRequest
  | { purpose: "closing"; menu: ClosingTask; invocationId?: string }
  | CompatPreparationRequest;

export type PreparedPackage<T = unknown> = {
  concept?: boolean;
  routeRequest?: string;
  catalogTools?: import("../../runtime/ollama-wire").OllamaTool[];
  sectionEdit?: import("../../runtime/note-creation").SectionEdit;
  purpose: PreparationPurpose;
  agentId: AgentId;
  modelProfileId: string;
  instructions: string;
  task: unknown;
  selectedScope?: CommanderPreparationRequest["selectedScope"];
  initialSearch?: SearchDraft;
  initialRead?: { name: string; args: Record<string, unknown> };
  localOnly?: boolean;
  checkHealth?: boolean;
  receiptFields?: string[];
  plan?: import("../../runtime/command-plan").CommandPlan;
  preparedCommand?: CommanderPreparationRequest["preparedCommand"];
  reminder?: boolean;
  policy: InvocationPolicy;
  outputSchema: z.ZodType<T> | z.ZodTypeAny;
  outputJsonSchema?: Record<string, unknown>;
  history: ContextMessage[];
  images?: string[];
  sources: Array<{ id: string; kind: string; audience: string[]; version?: string }>;
  bounds?: Record<string, number>;
  omissions?: Record<string, number>;
  renderValue?: (history: readonly ContextMessage[]) => unknown;
  terminalOutput?: (result: ActionResult) => T | undefined;
  runtimeFacts?: RuntimeFact[];
  /** Main-owned phase transition; only narrows the wire/dispatch surface to contract output. */
  finalization?: () => Record<string, unknown> | undefined;
  finalizationSchema?: Record<string, unknown>;
};

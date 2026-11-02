import { randomUUID } from "node:crypto";
import type { ChatEvent } from "../../shared/chat-ipc";
import {
  PLATFORM_SCENARIO,
  visualRunActive,
  visualScenarioIdSchema,
  type VisualRun,
  type VisualRunnerInfo,
} from "../../shared/visual-runner";

type Submission = {
  threadId: string;
  userMessageId: string;
  assistantMessageId: string;
  text: string;
  branchAnchor?: string;
  attachmentIds: string[];
};
type OwnedRun = {
  view: VisualRun;
  saved: boolean;
  done: boolean;
  cancelled: boolean;
  invalidTool: boolean;
  text: string;
  evidenceFailed: boolean;
};
export type VisualRunnerSession = {
  info(): VisualRunnerInfo;
  start(id: string): Promise<VisualRun>;
  snapshot(id?: string): VisualRun | null;
  ownsThread(id: string): boolean;
  authorizeUserMessage(threadId: string, message: unknown): void;
  admit(input: Submission): void;
  authorizeWork(input: Submission & { turnId: string }): void;
  authorizeTool(input: { threadId: string; turnId?: string; actor: string }): boolean;
  admissionFailed(input: { threadId: string; assistantMessageId: string }, message: string): void;
  observe(turnId: string, event: ChatEvent): void;
  stop(input: { runId: string; turnId?: string }): VisualRun;
};
let installed: VisualRunnerSession | undefined;
export const getVisualRunner = (): VisualRunnerSession | undefined => installed;
export function installVisualRunner(session: VisualRunnerSession): void {
  if (installed) throw new Error("A visible runner is already installed in this process.");
  installed = session;
}

/** One process-local curated run. Durable chat/queue/receipts remain owned by the normal controller. */
export function createVisualRunnerSession(deps: {
  sessionId: string;
  model: string;
  platform: string;
  ensureModel: () => Promise<void>;
  createThread: (id: string) => void;
  busy: () => boolean;
  turnActive: (turnId: string) => boolean;
  cancel: (turnId: string) => boolean;
  modelCalls: (threadId: string) => number;
  record: (runId: string, value: unknown) => void;
}): VisualRunnerSession {
  let active: OwnedRun | undefined;
  const history = new Map<string, OwnedRun>();
  const record = (run: OwnedRun, event: unknown): void => {
    try {
      deps.record(run.view.id, event);
    } catch {
      run.evidenceFailed = true;
      run.view.summary = "Runner evidence could not be saved.";
    }
  };
  const refresh = (run: OwnedRun): VisualRun => {
    run.view.modelCalls = deps.modelCalls(run.view.threadId);
    if (run.done && run.saved && (!run.view.turnId || !deps.turnActive(run.view.turnId)) && visualRunActive(run.view)) {
      const platformNamed = deps.platform === "win32" ? /win32|windows/iu.test(run.text) : run.text.toLowerCase().includes(deps.platform);
      const passed =
        run.view.workflowStatus === "completed" &&
        run.view.receiptIds.length === 1 &&
        platformNamed &&
        !run.invalidTool &&
        !run.evidenceFailed;
      run.view.state = run.cancelled ? "stopped" : passed ? "passed" : "failed";
      run.view.finishedAt = Date.now();
      run.view.phase = "Saved and settled";
      run.view.summary ??= run.cancelled
        ? "Stopped. Verified results remain in this chat."
        : passed
          ? "Expected platform receipt and completed reply verified."
          : "The observed workflow or reply did not meet this scenario's expectations.";
      record(run, { kind: "result", run: run.view });
      if (run.evidenceFailed) run.view.state = "failed";
    }
    return structuredClone(run.view);
  };
  const requireRun = (id: string): OwnedRun => {
    const run = history.get(id);
    if (!run) throw new Error("Unknown runner identity.");
    return run;
  };
  return {
    info(): VisualRunnerInfo {
      return { sessionId: deps.sessionId, model: deps.model, scenarios: [PLATFORM_SCENARIO] };
    },
    async start(id: string): Promise<VisualRun> {
      visualScenarioIdSchema.parse(id);
      if (active) refresh(active);
      if ((active && visualRunActive(active.view)) || deps.busy())
        throw new Error("The previous run must finish saving before another run can start.");
      const run: OwnedRun = {
        view: {
          id: randomUUID(),
          scenarioId: "env-platform",
          threadId: randomUUID(),
          prompt: PLATFORM_SCENARIO.prompt,
          state: "preparing",
          phase: "Preparing local model",
          startedAt: Date.now(),
          receiptIds: [],
          toolEvents: 0,
          modelCalls: 0,
        },
        saved: false,
        done: false,
        cancelled: false,
        invalidTool: false,
        text: "",
        evidenceFailed: false,
      };
      active = run;
      history.set(run.view.id, run);
      while (history.size > 20) history.delete(history.keys().next().value!);
      record(run, { kind: "start", run: run.view });
      try {
        await deps.ensureModel();
        if (run.cancelled) {
          run.view.state = "stopped";
          run.view.finishedAt = Date.now();
          throw new Error("Stopped before submission.");
        }
        if (run.evidenceFailed) throw new Error("Runner evidence could not be saved.");
        deps.createThread(run.view.threadId);
        run.view.state = "ready";
        run.view.phase = "Ready for automatic submission";
        return refresh(run);
      } catch (error) {
        run.view.state = run.cancelled ? "stopped" : "failed";
        run.view.finishedAt = Date.now();
        run.view.summary = error instanceof Error ? error.message : "Runner preparation failed.";
        record(run, { kind: "preparation-failed", run: run.view });
        throw error;
      }
    },
    snapshot(id?: string): VisualRun | null {
      const run = id ? requireRun(id) : active;
      return run ? refresh(run) : null;
    },
    ownsThread(id: string): boolean {
      return [...history.values()].some((run) => run.view.threadId === id);
    },
    authorizeUserMessage(threadId: string, message: unknown): void {
      const parsed = typeof message === "object" && message !== null ? (message as Record<string, unknown>) : {};
      const content = Array.isArray(parsed.content) ? parsed.content : [];
      if (
        !active ||
        threadId !== active.view.threadId ||
        !["ready", "running", "stopping", "saving"].includes(active.view.state) ||
        parsed.role !== "user" ||
        content.length !== 1 ||
        content[0]?.type !== "text" ||
        content[0]?.text !== active.view.prompt
      )
        throw new Error("Only the owned predefined user message can be stored by the runner renderer.");
    },
    admit(input: Submission): void {
      if (
        !active ||
        active.view.state !== "ready" ||
        input.threadId !== active.view.threadId ||
        input.text !== active.view.prompt ||
        input.branchAnchor ||
        input.attachmentIds.length
      )
        throw new Error("Only the selected runner's predefined first message may be submitted.");
      active.view.userMessageId = input.userMessageId;
      active.view.assistantMessageId = input.assistantMessageId;
      active.view.state = "running";
      active.view.phase = "Submitting through normal chat";
      record(active, { kind: "submission", input });
    },
    authorizeWork(input: Submission & { turnId: string }): void {
      const run = active?.view;
      if (
        !run ||
        !["running", "stopping"].includes(run.state) ||
        input.threadId !== run.threadId ||
        input.text !== run.prompt ||
        input.userMessageId !== run.userMessageId ||
        input.assistantMessageId !== run.assistantMessageId ||
        input.turnId !== run.turnId ||
        input.attachmentIds.length ||
        input.branchAnchor
      )
        throw new Error("This turn is not owned by the active visible scenario.");
    },
    authorizeTool(input: { threadId: string; turnId?: string; actor: string }): boolean {
      return (
        !!active &&
        active.view.state === "running" &&
        input.actor === "model" &&
        input.threadId === active.view.threadId &&
        input.turnId === active.view.turnId
      );
    },
    admissionFailed(input: { threadId: string; assistantMessageId: string }, message: string): void {
      if (
        !active ||
        active.view.threadId !== input.threadId ||
        active.view.assistantMessageId !== input.assistantMessageId ||
        active.view.turnId
      )
        return;
      active.view.state = "failed";
      active.view.summary = message;
      active.view.finishedAt = Date.now();
      record(active, { kind: "admission-failed", run: active.view });
    },
    observe(turnId: string, event: ChatEvent): void {
      const run = active;
      if (!run) return;
      if (
        event.type === "turn_identity" &&
        event.threadId === run.view.threadId &&
        event.userMessageId === run.view.userMessageId &&
        event.assistantMessageId === run.view.assistantMessageId
      )
        run.view.turnId ??= turnId;
      if (run.view.turnId !== turnId) return;
      record(run, { kind: "chat-event", turnId, event });
      if (event.type === "routing_stage") run.view.phase = `Routing: ${event.stage.state}`;
      if (event.type === "stage") run.view.phase = `${event.stage.label}: ${event.stage.state}`;
      if (event.type === "execution") run.view.workflowStatus = event.execution.status;
      if (event.type === "delta") run.text += event.text;
      if (event.type === "tool_result") {
        run.view.toolEvents++;
        if (
          event.name === "actions.invoke" &&
          event.result.action === "environment.platform" &&
          event.result.status === "success" &&
          event.result.receiptId &&
          !run.view.receiptIds.includes(event.result.receiptId)
        )
          run.view.receiptIds.push(event.result.receiptId);
        if (event.result.status === "denied" || (event.name === "actions.invoke" && event.result.action !== "environment.platform"))
          run.invalidTool = true;
      }
      if (event.type === "approval") run.invalidTool = true;
      if (event.type === "turn_status" && event.stop === "cancelled") run.cancelled = true;
      if (event.type === "finalization") {
        run.saved = event.state === "saved";
        run.view.state = "saving";
        if (event.state === "failed") run.view.summary = event.message;
      }
      if (event.type === "done") run.done = true;
    },
    stop(input: { runId: string; turnId?: string }): VisualRun {
      const run = requireRun(input.runId);
      refresh(run);
      if (run !== active || !visualRunActive(run.view)) return structuredClone(run.view);
      if (run.view.turnId && input.turnId !== run.view.turnId) throw new Error("Stop does not match the owned active turn.");
      if (run.view.turnId) {
        if (!deps.cancel(run.view.turnId)) throw new Error("The response is already finalizing; keep observing until saving settles.");
        run.view.state = "stopping";
      } else if (run.view.state === "preparing") run.view.state = "stopping";
      else {
        run.view.state = "stopped";
        run.view.finishedAt = Date.now();
      }
      run.cancelled = true;
      run.view.phase = "Stopping owned scenario";
      record(run, { kind: "stop-requested", run: run.view });
      return structuredClone(run.view);
    },
  };
}

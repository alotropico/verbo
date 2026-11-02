import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { initializeThread, renameThread } from "../services/conversations";
import { loadSettings } from "../services/settings-store";
import { createRunnerModelService } from "../services/service-host";
import { turnDispatcher } from "../runtime/queue-service";
import { inferenceMeasurements } from "../runtime/prompt-eval";
import { liveById, requestTurnCancel, subscribeTurnEvents } from "../runtime/turn-session";
import { assertRunnerPath, type VisualRunnerPaths } from "./paths";
import { createVisualRunnerSession, installVisualRunner } from "./session";

export function bootstrapVisualRunner(paths: VisualRunnerPaths): () => Promise<void> {
  const model = createRunnerModelService();
  mkdirSync(paths.evidence, { recursive: true });
  const runner = createVisualRunnerSession({
    sessionId: paths.sessionId,
    model: loadSettings().model,
    platform: process.platform,
    ensureModel: async () => {
      const state = await model.boot();
      if (state.state !== "ready") throw new Error(state.error ?? state.detail);
    },
    createThread: (id) => {
      initializeThread(id);
      renameThread(id, "Runner · Read the platform");
    },
    busy: () => !!turnDispatcher().activeTurn() || !!turnDispatcher().snapshot("").serviceHold,
    turnActive: (id) => !!liveById(id) || turnDispatcher().activeTurn()?.turnId === id,
    cancel: requestTurnCancel,
    modelCalls: (threadId) => inferenceMeasurements.list().filter((item) => item.threadId === threadId).length,
    record: (id, value) => {
      const file = join(paths.evidence, `${id}.jsonl`);
      assertRunnerPath(paths.root, file);
      appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...(value as object) })}\n`, "utf8");
    },
  });
  installVisualRunner(runner);
  const unsubscribe = subscribeTurnEvents((id, event) => runner.observe(id, event));
  return async () => {
    unsubscribe();
    await model.shutdown();
  };
}

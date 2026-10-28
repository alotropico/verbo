/**
 * Required state/recovery scenarios, each linked to the composed tests that exercise the real boundary
 * (store + controller + runner + Alo child, or the renderer session logic). `state-scenarios.test.ts` fails
 * when a referenced test no longer exists; the tests themselves run in the ordinary suites, so a passing
 * full run is the evidence that every row holds.
 */
export type StateScenario = {
  id: string;
  row: string;
  tests: { file: string; title: string }[];
};

export const STATE_SCENARIOS: readonly StateScenario[] = [
  {
    id: "crash-and-uncertain-effects",
    row: "Crash before dispatch / after effect before receipt",
    tests: [
      {
        file: "src/main/db/workflow-executions.test.ts",
        title: "claims once before dispatch, rejects changed attempts and suspends uncertain effects at restart",
      },
      {
        file: "src/main/db/workflow-executions.test.ts",
        title: "does not mistake an approval receipt or uncertain result for a completed effect on restart",
      },
      {
        file: "src/main/runtime/fault-injection.test.ts",
        title: "reconciles crash before dispatch and uncertain effects without replaying",
      },
    ],
  },
  {
    id: "receipt-and-final-publication",
    row: "Receipt written before settle / final saved before emit",
    tests: [
      {
        file: "src/main/runtime/controller.test.ts",
        title: "persists the final before done, closes observation before promotion, and replays without work",
      },
      { file: "src/main/runtime/controller.test.ts", title: "recovers pending presentation after restart without invoking the worker" },
      {
        file: "src/main/runtime/controller.test.ts",
        title: "regenerates conversation but reuses operational receipts without another execution",
      },
      {
        file: "src/main/runtime/workflow-runner.test.ts",
        title: "resumes a required answer without repeating an already completed mutation even when the worker asks again",
      },
    ],
  },
  {
    id: "concurrent-resume",
    row: "Concurrent resume / stale revision",
    tests: [
      { file: "src/main/runtime/fault-injection.test.ts", title: "rejects concurrent resume on stale execution revision" },
      { file: "src/main/db/workflow-executions.test.ts", title: "keeps command Memory in Alo and rejects stale app state writers" },
    ],
  },
  {
    id: "approval-binding",
    row: "Duplicate/foreign/expired/post-cancel approval",
    tests: [
      {
        file: "src/main/capabilities/approval-state.test.ts",
        title: "rejects foreign-thread, duplicate, expired and post-cancel decisions with no effect; approval alone is not completion",
      },
      { file: "../alo/test/domain/files/mutation-plan.test.ts", title: "rejects the wrong session, thread, or an expired plan" },
      {
        file: "src/main/runtime/interrupted-turns.test.ts",
        title: "restores a pending card, applies %s once and persists its decided result",
      },
      {
        file: "src/main/runtime/interrupted-turns.test.ts",
        title: "refuses foreign-thread decisions without changing the recovered operation",
      },
      {
        file: "src/main/runtime/local-command-recovery.test.ts",
        title: "journals a slash-command approval before waiting and replaces it with one settled history result",
      },
    ],
  },
  {
    id: "permission-and-guidance-change",
    row: "Permissions or guidance change while suspended",
    tests: [
      { file: "src/main/runtime/fault-injection.test.ts", title: "blocks continuation when guidance changes while suspended" },
      {
        file: "src/main/runtime/workflow-runner.test.ts",
        title: "revalidates a removed or revoked target on resume without dispatching or replaying",
      },
    ],
  },
  {
    id: "answer-and-branch-binding",
    row: "New answer / branch switch / queued unrelated yes",
    tests: [
      {
        file: "src/main/runtime/workflow-runner.test.ts",
        title: "suspends preexisting pending work when a queued yes is promoted, without binding it as an answer",
      },
      {
        file: "src/main/runtime/workflow-runner.test.ts",
        title: "reports the original stored purpose on a continuation and excludes foreign-branch data",
      },
      {
        file: "src/main/runtime/controller.test.ts",
        title: "parents promoted follow-ups after the persisted final on their selected branch",
      },
    ],
  },
  {
    id: "missing-or-incompatible-state",
    row: "Missing asset / malformed or incompatible checkpoint",
    tests: [
      {
        file: "src/main/runtime/fault-injection.test.ts",
        title: "handles missing asset gracefully without crashing or hallucinating content",
      },
      {
        file: "src/main/runtime/state-matrix.test.ts",
        title: "an incompatible or malformed checkpoint is an explicit recoverable error with no silent reset or version rewrite",
      },
      {
        file: "src/main/runtime/state-matrix.test.ts",
        title: "a saved v1 execution resumes with its exact v1 grants (no inherited web authority) while a new v2 execution gains web",
      },
    ],
  },
  {
    id: "cancellation",
    row: "Cancel during inference, service startup or HTTP",
    tests: [
      { file: "src/main/runtime/fault-injection.test.ts", title: "settles turn as cancelled immediately when abort signal fires" },
      {
        file: "src/main/web/binding.test.ts",
        title: "does not start anything when already cancelled, and a cancelled waiter does not stop the shared start",
      },
      {
        file: "../alo/test/domain/capabilities/web.test.ts",
        title: "honors cancellation before and during the request, and a request timeout",
      },
    ],
  },
  {
    id: "web-restart-and-cursors",
    row: "Web restart / expired or replayed cursor",
    tests: [
      {
        file: "src/main/runtime/fault-injection.test.ts",
        title: "rejects expired and restarted-service cursors through a real web.next dispatch",
      },
      {
        file: "src/main/web/web-durability.test.ts",
        title: "a cursor can be used by only one of several concurrent processes and a restarted service is denied through the bridge",
      },
    ],
  },
  {
    id: "persistence-failure",
    row: "Persistence failure during settlement/publication",
    tests: [
      { file: "src/main/runtime/controller.test.ts", title: "holds a failed save visibly and shares repeated persistence-only retries" },
      {
        file: "src/main/runtime/controller.test.ts",
        title: "does not move a newer head after a lost save acknowledgement or renderer echo",
      },
      {
        file: "src/main/runtime/interrupted-turns.test.ts",
        title: "keeps a failed recovery save pending without running work or effects",
      },
    ],
  },
  {
    id: "renderer-reconnect",
    row: "Renderer reconnect / stale or duplicate events",
    tests: [
      {
        file: "src/main/runtime/controller.test.ts",
        title: "reattaches to one invocation and persists preparation cancellation before releasing",
      },
      {
        file: "src/renderer/src/runtime/settings-resource.test.ts",
        title: "discards a read that raced a mutation and coalesces invalidations",
      },
      {
        file: "src/renderer/src/runtime/settings-session.test.ts",
        title: "keeps one canonical autosave across views and retains failed writes for retry",
      },
      {
        file: "src/shared/chat-projection.test.ts",
        title: "keeps the last phase active through Decision, execution, and reporting handoffs",
      },
    ],
  },
  {
    id: "service-stop-isolation",
    row: "Service Stop isolation",
    tests: [
      { file: "src/main/services/service-manager.test.ts", title: "stops web without suppressing or stopping voice or Ollama (I-02)" },
      {
        file: "src/main/services/service-manager.test.ts",
        title: "stopping voice leaves web and Ollama untouched (both directions of service isolation)",
      },
      {
        file: "src/main/services/service-manager.test.ts",
        title: "kills a start that completes after Stop and keeps the service suppressed",
      },
    ],
  },
];

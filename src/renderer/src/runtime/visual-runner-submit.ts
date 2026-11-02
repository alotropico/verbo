import type { VisualRun } from "@shared/visual-runner";

type SubmissionRuntime = {
  switchThread: (id: string) => Promise<void> | void;
  state: () => { remoteId?: string; loading: boolean; running: boolean; messages: number };
  setText: (text: string) => void;
  send: () => void;
};

/** Only composer submission: the normal adapter constructs and persists both message identities. */
export async function submitVisualRun(run: VisualRun, getRuntime: () => SubmissionRuntime, stillReady: () => Promise<boolean>): Promise<void> {
  if (run.state !== "ready") throw new Error("Runner is not ready for submission.");
  await getRuntime().switchThread(run.threadId);
  const deadline = Date.now() + 10_000;
  while ((getRuntime().state().remoteId !== run.threadId || getRuntime().state().loading) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!(await stillReady())) throw new Error("Runner is no longer ready for submission.");
  const runtime = getRuntime();
  const state = runtime.state();
  if (state.remoteId !== run.threadId || state.loading || state.running || state.messages !== 0)
    throw new Error("The owned empty conversation is not ready for submission.");
  runtime.setText(run.prompt);
  runtime.send();
}

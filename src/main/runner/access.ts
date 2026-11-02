import { getVisualRunner } from "./session";

/** Normal IPC handlers remain shared, but a runner can only address its own chats. */
export function assertRunnerThread(threadId?: string): void {
  const runner = getVisualRunner();
  if (runner && (!threadId || !runner.ownsThread(threadId))) {
    throw new Error("Thread is not owned by this runner session.");
  }
}

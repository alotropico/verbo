import { ExportedMessageRepository, type ThreadMessageLike } from "@assistant-ui/react";

type History = Awaited<ReturnType<typeof window.verbo.storage.loadMessages>>;
type View = {
  threadId: () => string | undefined;
  state: () => { isRunning: boolean; messages: readonly unknown[] };
  replace: (repository: ExportedMessageRepository) => void;
};

/** A recovered decision has no stream to refresh it. Do not replace live, switched or newly edited history. */
export async function refreshOperationHistory(view: View, threadId: string, load: (id: string) => Promise<History>): Promise<void> {
  const before = view.state();
  if (before.isRunning || view.threadId() !== threadId) return;
  const history = await load(threadId);
  const after = view.state();
  if (after.isRunning || view.threadId() !== threadId || after.messages !== before.messages) return;
  view.replace(
    ExportedMessageRepository.fromBranchableArray(history.messages as { message: ThreadMessageLike; parentId: string | null }[], {
      headId: history.headId,
    }),
  );
}

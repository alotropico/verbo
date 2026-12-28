import { useAui } from "@assistant-ui/react";
import { notifyChatsDeleted } from "@/lib/notify";
import { useConfirmation } from "./confirmation-context";

export function useDeleteChat(): (id: string, title?: string, beforeDelete?: () => void) => void {
  const aui = useAui();
  const confirm = useConfirmation();
  return (id, title, beforeDelete) => {
    void confirm({
      title: "Delete chat?",
      message: "Permanently delete " + (title || "this chat") + "? This cannot be undone.",
      confirmLabel: "Delete chat",
      destructive: true,
      onConfirm: async () => {
        beforeDelete?.();
        await aui.threads.item({ id }).delete();
        notifyChatsDeleted(1);
      },
    });
  };
}

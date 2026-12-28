import { useAui, useAuiState } from "@assistant-ui/react";
import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { historyTarget, startHistory, visit } from "./navigation-history";
import { SettingsNavigationContext } from "./settings-navigation-context";

export function SettingsNavigationProvider({ children }: { children: ReactNode }): ReactElement {
  const aui = useAui();
  const chatId = useAuiState(({ threads }) => (threads.mainThreadId === threads.newThreadId ? null : threads.mainThreadId));
  const threads = useAuiState((state) => state.threads.threadIds);
  const archived = useAuiState((state) => state.threads.archivedThreadIds);
  const available = useMemo(() => new Set([...threads, ...archived]), [threads, archived]);
  const [history, setHistory] = useState(() => startHistory(chatId));
  const [observedChat, setObservedChat] = useState(chatId);
  const [subtabs, setSubtabs] = useState<Record<string, string>>({
    model: "conversational",
    prompts: "conversational",
    actions: "general",
  });

  // Include switches made by the runtime (voice, /new, first send, deletion).
  // A switch from Back or Forward already points at this page, so visit is a no-op.
  if (observedChat !== chatId) {
    setObservedChat(chatId);
    // Deleting the underlying thread can switch the runtime to New while browsing the archive.
    setHistory((previous) =>
      previous.entries[previous.index].kind === "archive" ? previous : visit(previous, { kind: "chat", id: chatId }),
    );
  }

  const page = history.entries[history.index];
  const opened = page.kind === "settings";
  const tab = opened ? page.tab : "model";
  const back = historyTarget(history, -1, (id) => available.has(id));
  const forward = historyTarget(history, 1, (id) => available.has(id));

  const go = (index: number | null): void => {
    if (index === null) return;
    const target = history.entries[index];
    setHistory({ ...history, index });
    if (target.kind === "settings") {
      const { tab, subtab } = target;
      if (subtab) setSubtabs((old) => ({ ...old, [tab]: subtab }));
    } else if (target.kind === "chat" && target.id !== chatId) {
      if (target.id === null) aui.threads().switchToNewThread();
      else aui.threads().switchToThread(target.id, { unarchive: false });
    }
  };

  const recordChat = useCallback((id: string | null) => {
    setHistory((previous) => visit(previous, { kind: "chat", id }));
  }, []);
  const selectTab = useCallback(
    (tab: string, subtab = subtabs[tab]) => {
      if (subtab && subtab !== subtabs[tab]) setSubtabs((old) => ({ ...old, [tab]: subtab }));
      setHistory((previous) => visit(previous, { kind: "settings", tab, subtab }));
    },
    [subtabs],
  );
  const selectModule = (value: string): void => {
    if (value === "web") selectTab("web");
    else selectTab("actions", value === "obsidian" ? "general" : value === "ags" ? "projects" : value);
  };
  const openSettings = useCallback(
    (target?: { tab?: string; module?: string }) => {
      const requested = target?.tab ?? "model";
      if (requested === "memory" || requested === "files") selectTab("actions", requested);
      else if (requested === "actions") selectTab("actions", target?.module);
      else selectTab(requested === "voice" ? "listening" : requested);
    },
    [selectTab],
  );
  useEffect(() => {
    const open = (event: Event): void =>
      openSettings((event as CustomEvent<{ tab?: string; module?: string }>).detail ?? { tab: "memory" });
    window.addEventListener("verbo:open-settings", open);
    return () => window.removeEventListener("verbo:open-settings", open);
  }, [openSettings]);
  return (
    <SettingsNavigationContext
      value={{
        opened,
        chatHidden: page.kind !== "chat",
        archiveOpened: page.kind === "archive",
        statsTab: page.kind === "stats" ? page.tab : null,
        openStats: (tab = "overview") => setHistory((previous) => visit(previous, { kind: "stats", tab })),
        archivedChat: chatId !== null && archived.includes(chatId),
        openArchive: () => setHistory((previous) => visit(previous, { kind: "archive" })),
        openSavedChat: (id) => {
          recordChat(id);
          if (id !== chatId) aui.threads().switchToThread(id, { unarchive: false });
        },
        tab,
        module: subtabs.actions,
        modelRole: subtabs.model,
        promptRole: subtabs.prompts,
        selectModelRole: (role) => selectTab("model", role),
        selectPromptRole: (role) => selectTab("prompts", role),
        recordChat,
        showChat: () => recordChat(chatId),
        openSettings,
        selectTab,
        selectModule,
        canGoBack: back !== null,
        canGoForward: forward !== null,
        goBack: () => go(back),
        goForward: () => go(forward),
      }}
    >
      {children}
    </SettingsNavigationContext>
  );
}

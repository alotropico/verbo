"use client";
import { useConfirmation } from "../../confirmation-context";
import { useSettingsNavigation } from "../../settings-navigation-context";

import { ActionIcon, Button, Box, Input, Tooltip, type ButtonProps } from "@mantine/core";
import { CHAT_TRANSFER_ACTIONS, transferChat, type ChatTransferAction } from "@/lib/chat-transfer";
import { publishCommandStatus } from "@/runtime/command-status";
import { readThreadInteraction } from "@/runtime/latest-exchange";
import { subscribeThreadActivity, threadActivity, timestampMs } from "@/runtime/thread-activity";
import { useSettingsSession } from "@/hooks/settings-session-context";
import { notify } from "@/lib/notify";
import { ChatMetadataModal } from "../../ChatMetadataModal";
import { useDeleteChat } from "../../use-delete-chat";
import { useChatSelection } from "@/components/chat-selection-context";
import { cx } from "@/lib/cx";
import a11y from "@/lib/a11y.module.css";
import { readExportMessages, type ChatExport } from "@shared/chat-export";
import { chatPlaceholderTitle } from "@shared/thread-title";
import { savedRemoteThreadId } from "@shared/thread-identity";
import { ChatMiniature } from "./thread-miniature";
import { PendingIndicator } from "./pending-indicator";
import { formatTimeAgo, readClock, subscribeClock } from "@/runtime/relative-time";
import { AuiIf, ThreadListItemMorePrimitive, ThreadListItemPrimitive, ThreadListPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, CircleAlertIcon, TriangleAlertIcon, ArchiveIcon, ChartColumnIcon, RefreshCwIcon, SettingsIcon, InfoIcon, CopyIcon, DownloadIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, SearchIcon, TrashIcon, XIcon } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import styles from "./thread-list.module.css";

export const ThreadList: FC = () => {
  const [search, setSearch] = useState("");
  const hasThreads = useAuiState((s) => s.threads.threadIds.length > 0);
  const { selectVisible } = useChatSelection();

  return (
    <ThreadListRoot
      onKeyDown={(event) => {
        if (event.key !== "a" || event.shiftKey || event.altKey) return;
        if (!(event.ctrlKey || event.metaKey)) return;
        const target = event.target;
        if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable='true']")) {
          return;
        }
        event.preventDefault();
        selectVisible();
      }}
    >
      <div className={styles.searchRow}>
        <HistoryButtons />
        {hasThreads && <ThreadListSearch value={search} onValueChange={setSearch} />}
      </div>
      <ThreadListItems searchQuery={hasThreads ? search : ""} />
      <div className={styles.sidebarActions}>
        <ThreadListNew />
        <SidebarTools />
      </div>
    </ThreadListRoot>
  );
};

const HistoryButtons: FC = () => {
  const { canGoBack, canGoForward, goBack, goForward } = useSettingsNavigation();
  return (
    <div className={styles.history} role="group" aria-label="Navigation history">
      {[
        { label: "Back", icon: ArrowLeftIcon, enabled: canGoBack, onClick: goBack },
        { label: "Forward", icon: ArrowRightIcon, enabled: canGoForward, onClick: goForward },
      ].map(({ label, icon: Icon, enabled, onClick }) => (
        <Tooltip key={label} label={label} events={{ hover: true, focus: true, touch: false }}>
          <ActionIcon
            aria-label={label}
            type="button"
            variant="subtle"
            size={28}
            className={styles.historyButton}
            disabled={!enabled}
            onClick={onClick}
          >
            <Icon size={16} aria-hidden />
          </ActionIcon>
        </Tooltip>
      ))}
    </div>
  );
};

const SidebarTools: FC = () => {
  const aui = useAui();
  const confirm = useConfirmation();
  const session = useSettingsSession();
  const { openSettings, opened, openArchive, archiveOpened, archivedChat, statsTab, openStats } = useSettingsNavigation();
  const { cancel } = useChatSelection();

  const reload = async (): Promise<void> => {
    try {
      await session.flushAndAssertSaved();
    } catch {
      notify({ message: "Could not save settings. Check your changes before refreshing.", tone: "error" });
      return;
    }
    window.verbo.window.reload();
  };

  const refresh = (): void => {
    const { text, attachments } = aui.composer().getState();
    if (text.trim() || attachments.length) {
      void confirm({
        title: "Refresh Verbo?",
        message: "Refreshing will discard your unsent message and any attachments.",
        confirmLabel: "Discard and refresh",
        destructive: true,
        onConfirm: reload,
      });
      return;
    }
    void reload();
  };

  const actions = [
    { label: "Refresh", icon: RefreshCwIcon, onClick: refresh },
    {
      label: "Archive",
      icon: ArchiveIcon,
      onClick: () => {
        cancel();
        openArchive();
      },
      pressed: archiveOpened || (!opened && !statsTab && archivedChat),
    },
    {
      label: "Stats",
      icon: ChartColumnIcon,
      onClick: () => {
        cancel();
        openStats(statsTab ?? "overview");
      },
      pressed: statsTab !== null,
    },
    { label: "Settings", icon: SettingsIcon, onClick: () => openSettings(), pressed: opened },
  ];

  return (
    <>
      <hr className={styles.divider} />
      <div className={styles.tools} role="group" aria-label="Sidebar actions">
        {actions.map(({ label, icon: Icon, onClick, pressed }) => (
          <Tooltip key={label} label={label} events={{ hover: true, focus: true, touch: false }}>
            <ActionIcon
              type="button"
              variant="transparent"
              className={styles.tool}
              aria-label={label}
              aria-pressed={pressed}
              onClick={onClick}
            >
              <Icon size={18} aria-hidden />
            </ActionIcon>
          </Tooltip>
        ))}
      </div>
    </>
  );
};

export const ThreadListSearch = forwardRef<
  HTMLInputElement,
  Omit<ComponentPropsWithoutRef<"input">, "value" | "onChange" | "size"> & {
    value: string;
    onValueChange: (value: string) => void;
  }
>(({ className, value, onValueChange, ...props }, ref) => {
  return (
    <div data-slot="aui_thread-list-search" className={styles.searchWrap}>
      <Input
        ref={ref}
        type="search"
        radius="xl"
        value={value}
        onChange={(event) => onValueChange(event.currentTarget.value)}
        aria-label="Search threads"
        placeholder="Search threads"
        leftSection={<SearchIcon data-slot="aui_thread-list-search-icon" className={styles.searchIcon} />}
        leftSectionPointerEvents="none"
        rightSection={
          value.length > 0 ? (
            <ActionIcon
              variant="subtle"
              size="sm"
              aria-label="Clear search"
              className={styles.searchClear}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onValueChange("")}
            >
              <XIcon className={styles.searchIcon} />
            </ActionIcon>
          ) : null
        }
        rightSectionPointerEvents="auto"
        classNames={{ input: cx(styles.searchInput, className) }}
        {...props}
      />
    </div>
  );
});

ThreadListSearch.displayName = "ThreadListSearch";

export const ThreadListRoot: FC<ComponentPropsWithoutRef<typeof ThreadListPrimitive.Root>> = ({ className, ...props }) => {
  return <ThreadListPrimitive.Root data-slot="aui_thread-list-root" className={cx(styles.root, className)} {...props} />;
};

export const ThreadListItems: FC<ComponentPropsWithoutRef<"div"> & { searchQuery?: string }> = ({
  className,
  searchQuery = "",
  ...props
}) => {
  return (
    <div data-slot="aui_thread-list-items" className={cx(styles.items, className)} {...props}>
      <AuiIf condition={(s) => s.threads.isLoading}>
        <div className={styles.listLoading}>
          <PendingIndicator label="Loading threads" />
        </div>
      </AuiIf>
      <AuiIf condition={(s) => !s.threads.isLoading}>
        <ThreadListItemGroups searchQuery={searchQuery} />
      </AuiIf>
    </div>
  );
};

const useFilteredThreadIndices = (searchQuery = "") => {
  const threadIds = useAuiState((s) => s.threads.threadIds);
  const threadItems = useAuiState((s) => s.threads.threadItems);
  const query = searchQuery.trim().toLowerCase();

  return useMemo(() => {
    const itemsById = new Map<string, (typeof threadItems)[number]>(threadItems.map((item) => [item.id, item]));
    const filteredIndices = threadIds
      .map((id, index) => ({ id, index }))
      .filter(({ id }) => !query || (itemsById.get(id)?.title || chatPlaceholderTitle(id)).toLowerCase().includes(query))
      .map(({ index }) => index);
    return { threadIds, filteredIndices };
  }, [threadIds, threadItems, query]);
};

const ThreadListItemGroups: FC<{ searchQuery?: string }> = ({ searchQuery = "" }) => {
  const { threadIds, filteredIndices } = useFilteredThreadIndices(searchQuery);
  const { setVisibleIds } = useChatSelection();
  const query = searchQuery.trim();
  const viewport = useRef<HTMLDivElement>(null);
  const [windowState, setWindowState] = useState({ top: 0, height: 600 });
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [focusTarget, setFocusTarget] = useState<number | null>(null);
  const activeId = useAuiState((state) => state.threads.mainThreadId);
  const rowHeight = 52;
  const start = Math.max(0, Math.floor(windowState.top / rowHeight) - 6);
  const end = Math.min(filteredIndices.length, Math.ceil((windowState.top + windowState.height) / rowHeight) + 6);
  const rendered = Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
  if (focusedIndex !== null && focusedIndex < filteredIndices.length && !rendered.includes(focusedIndex)) rendered.push(focusedIndex);
  const visibleIds = useMemo(
    () =>
      filteredIndices.flatMap((index) => {
        const id = threadIds[index];
        return id ? [id] : [];
      }),
    [filteredIndices, threadIds],
  );
  setVisibleIds(visibleIds);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const resize = new ResizeObserver(() => setWindowState({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  const revealActive = useEffectEvent(() => {
    const element = viewport.current;
    if (!element) return;
    const index = visibleIds.indexOf(activeId);
    const top = Math.max(0, index) * rowHeight;
    if (query || top < element.scrollTop || top + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = query ? 0 : top;
    setWindowState({ top: element.scrollTop, height: element.clientHeight });
  });
  useEffect(() => {
    const frame = requestAnimationFrame(revealActive);
    return () => cancelAnimationFrame(frame);
  }, [activeId, query]);
  useEffect(() => {
    if (focusTarget === null) return;
    viewport.current
      ?.querySelector<HTMLButtonElement>(`[data-virtual-index="${focusTarget}"] [data-slot="aui_thread-list-item-trigger"]`)
      ?.focus();
  }, [focusTarget]);

  return (
    <div
      ref={viewport}
      className={styles.virtualViewport}
      onScroll={(event) => setWindowState({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
      onFocusCapture={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-virtual-index]");
        if (row) setFocusedIndex(Number(row.dataset.virtualIndex));
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedIndex(null);
      }}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest("input, [role='menu']")) return;
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-virtual-index]");
        const current = Number(row?.dataset.virtualIndex ?? 0);
        const target =
          event.key === "ArrowDown"
            ? current + 1
            : event.key === "ArrowUp"
              ? current - 1
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? filteredIndices.length - 1
                  : null;
        if (target === null || !filteredIndices.length) return;
        event.preventDefault();
        const next = Math.max(0, Math.min(filteredIndices.length - 1, target));
        const element = event.currentTarget;
        if (next * rowHeight < element.scrollTop) element.scrollTop = next * rowHeight;
        else if ((next + 1) * rowHeight > element.scrollTop + element.clientHeight)
          element.scrollTop = (next + 1) * rowHeight - element.clientHeight;
        setWindowState({ top: element.scrollTop, height: element.clientHeight });
        setFocusedIndex(next);
        setFocusTarget(next);
      }}
    >
      {query && !filteredIndices.length ? (
        <div data-slot="aui_thread-list-empty" className={styles.empty}>
          No threads found
        </div>
      ) : null}
      <Box h={filteredIndices.length * rowHeight} pos="relative">
        {rendered.map((position) => {
          const index = filteredIndices[position]!;
          return (
            <Box key={threadIds[index]} data-virtual-index={position} pos="absolute" top={position * rowHeight} w="100%" h={rowHeight}>
              <ThreadListPrimitive.ItemByIndex index={index} components={{ ThreadListItem }} />
            </Box>
          );
        })}
      </Box>
    </div>
  );
};

export const ThreadListNew = forwardRef<HTMLButtonElement, ButtonProps & { labelClassName?: string }>(
  ({ className, labelClassName, children, ...props }, ref) => {
    const { chatHidden, recordChat } = useSettingsNavigation();
    return (
      <div className={styles.newWrap}>
        <ThreadListPrimitive.New
          onClick={() => recordChat(null)}
          {...(chatHidden ? { "data-active": undefined, "aria-current": undefined } : {})}
          render={
            <Button
              ref={ref}
              variant="default"
              radius="xl"
              fullWidth
              justify="center"
              data-slot="aui_thread-list-new"
              className={cx(styles.newButton, className)}
              {...props}
            />
          }
        >
          {children ?? (
            <>
              <PlusIcon data-slot="aui_thread-list-new-icon" className={styles.newIcon} />
              <span data-slot="aui_thread-list-new-label" className={cx(styles.newLabel, labelClassName)}>
                New chat
              </span>
            </>
          )}
        </ThreadListPrimitive.New>
      </div>
    );
  },
);

ThreadListNew.displayName = "ThreadListNew";

function readMessageCount(custom: Record<string, unknown> | undefined): number {
  const value = custom?.messageCount;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const threadTriggers = (node: HTMLElement): HTMLButtonElement[] => {
  const root = node.closest("[data-slot='aui_thread-list-root']");
  if (!root) return [];
  return [...root.querySelectorAll<HTMLButtonElement>("[data-slot='aui_thread-list-item-trigger']")];
};

export const ThreadListItem: FC = () => {
  const { chatHidden, recordChat } = useSettingsNavigation();
  const isRunning = useAuiState((s) => s.threadListItem.isRunning);
  const itemId = useAuiState((s) => s.threadListItem.id);
  const remoteId = useAuiState((s) => savedRemoteThreadId(s.threadListItem));
  const title = useAuiState((s) => s.threadListItem.title);
  const storedAt = useAuiState((s) => {
    const item = s.threads.threadItems.find((entry) => entry.id === s.threadListItem.id);
    return timestampMs(item?.lastMessageAt);
  });
  const meta = useAuiState((s) => s.threads.threadItems.find((entry) => entry.id === s.threadListItem.id)?.custom);
  const storedCount = readMessageCount(meta);
  const live = useSyncExternalStore(
    subscribeThreadActivity,
    () => threadActivity(itemId),
    () => threadActivity(itemId),
  );
  const now = useSyncExternalStore(subscribeClock, readClock, readClock);
  const at = Math.max(storedAt, live?.at ?? 0);
  const count = Math.max(storedCount, live?.count ?? 0);
  const status = isRunning ? "loading" : live?.replyStatus ?? meta?.replyStatus ?? "success";
  const StatusIcon = status === "error" ? CircleAlertIcon
    : status === "warning" ? TriangleAlertIcon : CheckIcon;
  const statusLabel = status === "loading" ? "Loading" : status === "error" ? "Error"
    : status === "warning" ? "Warning" : "Completed";
  const family = live?.fallbackFamily ?? (typeof meta?.fallbackFamily === "string" ? meta.fallbackFamily : "");
  const messageLabel = `${count} ${count === 1 ? "message" : "messages"}`;
  const { cancel, extraIds, isSelected, selectRange, toggle } = useChatSelection();
  const [isRenaming, setIsRenaming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const selected = extraIds.length > 0 && isSelected(itemId);

  useEffect(() => {
    if (isRenaming || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    triggerRef.current?.focus();
  }, [isRenaming]);

  const onItemKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const trigger = target.closest<HTMLButtonElement>("[data-slot='aui_thread-list-item-trigger']");
    if (!trigger) return;

    const command = event.ctrlKey || event.metaKey;
    if ((event.key === "Enter" || event.key === " ") && command && !event.shiftKey) {
      event.preventDefault();
      toggle(itemId);
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && event.shiftKey) {
      event.preventDefault();
      selectRange(itemId);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.altKey || (command && event.shiftKey)) return;
    if (!command && !event.shiftKey) return;

    const triggers = threadTriggers(trigger);
    const next = triggers[triggers.indexOf(trigger) + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (!event.shiftKey) return;
    const nextId = next.closest("[data-thread-id]")?.getAttribute("data-thread-id");
    if (nextId) selectRange(nextId);
  };

  const metadataLine = count > 0 || isRunning ? (
    <span
      className={styles.itemMeta}
      data-reply-status={status}
      aria-label={[statusLabel, at > 0 && "Last message " + formatTimeAgo(at, now, true), messageLabel, family].filter(Boolean).join(", ")}
    >
      <span className={styles.replyIcon} title={statusLabel}>
        {status === "loading" ? <PendingIndicator size="compact" /> : <StatusIcon aria-hidden size={12} />}
      </span>
      <span className={styles.metaText}>
        {at > 0 && `${formatTimeAgo(at, now)} • `}
        {messageLabel}
        {family && <span title={"Model family: " + family}>{` • ${family}`}</span>}
      </span>
    </span>
  ) : null;

  return (
    <ThreadListItemPrimitive.Root
      data-slot="aui_thread-list-item"
      data-thread-id={itemId}
      {...(chatHidden ? { "data-active": undefined, "aria-current": undefined } : {})}
      data-selected={selected ? "true" : undefined}
      data-running={isRunning || undefined}
      className={styles.itemRoot}
      onKeyDown={onItemKeyDown}
    >
      {remoteId && <ChatMiniature key={remoteId} id={remoteId} title={title || chatPlaceholderTitle(itemId)} />}
      {isRenaming ? (
        <div className={cx(styles.trigger, styles.editing)}>
          <div className={styles.itemBody}>
            <ThreadListItemRename
              onDone={(restoreFocus) => {
                restoreFocusRef.current = restoreFocus;
                setIsRenaming(false);
              }}
            />
            {metadataLine}
          </div>
        </div>
      ) : (
        <ThreadListItemPrimitive.Trigger
          ref={triggerRef}
          data-slot="aui_thread-list-item-trigger"
          className={styles.trigger}
          onDoubleClick={(event) => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            if (!(event.target instanceof Element) || !event.target.closest("[data-slot='aui_thread-list-item-title']")) return;
            event.preventDefault();
            setIsRenaming(true);
          }}
          onClick={(event) => {
            if (event.shiftKey) {
              event.preventDefault();
              selectRange(itemId);
              return;
            }
            if (event.ctrlKey || event.metaKey) {
              event.preventDefault();
              toggle(itemId);
              return;
            }
            cancel();
            recordChat(itemId);
          }}
        >
          <span className={styles.itemBody}>
            <span data-slot="aui_thread-list-item-title" className={styles.itemTitle}>
              <ThreadListItemPrimitive.Title fallback={chatPlaceholderTitle(itemId)} />
            </span>
            {metadataLine}
          </span>
          {selected ? <span className={a11y.srOnly}>Selected</span> : null}
          {isRunning && <span className={a11y.srOnly}>Running</span>}
        </ThreadListItemPrimitive.Trigger>
      )}
      <ThreadListItemMore onRename={() => setIsRenaming(true)} />
    </ThreadListItemPrimitive.Root>
  );
};

const ThreadListItemRename: FC<{
  onDone: (restoreFocus: boolean) => void;
}> = ({ onDone }) => {
  const aui = useAui();
  const title = useAuiState((s) => s.threadListItem.title) ?? "";
  const [value, setValue] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const commit = (restoreFocus: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;

    const next = value.trim();
    if (!next || next === title) {
      onDone(restoreFocus);
      return;
    }

    // Deferred so a synchronous throw lands on the rejection path too.
    Promise.resolve()
      .then(() => aui.threadListItem.rename(next))
      .then(
        () => onDone(restoreFocus),
        () => {
          settledRef.current = false;
          if (restoreFocus) inputRef.current?.focus();
        },
      );
  };

  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onDone(true);
  };

  return (
    <Input
      ref={inputRef}
      autoFocus
      variant="unstyled"
      data-slot="aui_thread-list-item-rename"
      aria-label="Rename thread"
      maxLength={200}
      value={value}
      classNames={{ wrapper: styles.renameWrap, input: styles.renameInput }}
      onChange={(event) => setValue(event.currentTarget.value)}
      onBlur={() => commit(false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          commit(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          cancel();
        }
      }}
    />
  );
};

const transferSavedChat = async (
  action: ChatTransferAction,
  item: {
    id: string;
    remoteId: string | undefined;
    status: string;
    title?: string | undefined;
  },
): Promise<void> => {
  const title = item.title?.trim() || chatPlaceholderTitle(item.id);
  const savedId = savedRemoteThreadId({
    status: item.status,
    remoteId: item.remoteId,
  });
  const loaded = savedId ? await window.verbo.storage.loadMessages(savedId) : { messages: [], headId: null };
  const chat: ChatExport = {
    id: savedId ?? item.id,
    title,
    headId: loaded.headId,
    messages: readExportMessages(loaded.messages),
  };
  transferChat(chat, action, readThreadInteraction(chat.id) ?? readThreadInteraction(item.id));
};

const ThreadListItemMore: FC<{ onRename: () => void }> = ({ onRename }) => {
  const aui = useAui();
  const deleteChat = useDeleteChat();
  const remoteId = useAuiState((s) => savedRemoteThreadId(s.threadListItem));
  const [metadataOpen, setMetadataOpen] = useState(false);
  const transfer = (action: ChatTransferAction): void => {
    const item = aui.threadListItem.getState();
    void transferSavedChat(action, item).catch((error: unknown) => {
      publishCommandStatus({
        status: "error",
        summary: error instanceof Error ? error.message : "Could not read that chat for copying or export.",
      });
    });
  };

  return (
    <>
      <ThreadListItemMorePrimitive.Root sharedFocusGroup>
        <ThreadListItemMorePrimitive.Trigger
          render={
            <ActionIcon variant="subtle" data-slot="aui_thread-list-item-more" className={styles.moreTrigger} aria-label="More options" />
          }
        >
          <MoreHorizontalIcon className={styles.moreIcon} />
          <span className={a11y.srOnly}>More options</span>
        </ThreadListItemMorePrimitive.Trigger>
        <ThreadListItemMorePrimitive.Content
          side="right"
          align="start"
          sideOffset={6}
          data-slot="aui_thread-list-item-more-content"
          className={styles.moreContent}
        >
          <ThreadListItemMorePrimitive.Item data-slot="aui_thread-list-item-more-item" className={styles.moreItem} onSelect={onRename}>
            <PencilIcon className={styles.moreItemIcon} />
            Rename
          </ThreadListItemMorePrimitive.Item>
          {remoteId && (
            <ThreadListItemMorePrimitive.Item
              data-slot="aui_thread-list-item-more-item"
              className={styles.moreItem}
              onSelect={() => setMetadataOpen(true)}
            >
              <InfoIcon className={styles.moreItemIcon} />
              Chat metadata
            </ThreadListItemMorePrimitive.Item>
          )}
          {CHAT_TRANSFER_ACTIONS.map((action) => (
            <ThreadListItemMorePrimitive.Item
              key={action.id}
              data-slot="aui_thread-list-item-more-item"
              className={styles.moreItem}
              onSelect={() => transfer(action)}
            >
              {action.mode === "copy" ? <CopyIcon className={styles.moreItemIcon} /> : <DownloadIcon className={styles.moreItemIcon} />}
              {action.label}
            </ThreadListItemMorePrimitive.Item>
          ))}
          <ThreadListItemPrimitive.Archive
            render={<ThreadListItemMorePrimitive.Item data-slot="aui_thread-list-item-more-item" className={styles.moreItem} />}
          >
            <ArchiveIcon className={styles.moreItemIcon} />
            Archive
          </ThreadListItemPrimitive.Archive>
          <ThreadListItemMorePrimitive.Item
            data-slot="aui_thread-list-item-more-item"
            className={cx(styles.moreItem, styles.moreItemDestructive)}
            onSelect={() => {
              const item = aui.threadListItem.getState();
              deleteChat(item.id, item.title);
            }}
          >
            <TrashIcon className={styles.moreItemIcon} />
            Delete
          </ThreadListItemMorePrimitive.Item>
        </ThreadListItemMorePrimitive.Content>
      </ThreadListItemMorePrimitive.Root>
      {metadataOpen && remoteId && <ChatMetadataModal key={remoteId} id={remoteId} onClose={() => setMetadataOpen(false)} />}
    </>
  );
};

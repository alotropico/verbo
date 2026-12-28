import { useAui, useAuiState } from "@assistant-ui/react";
import { ActionIcon, Button, Group, Text, TextInput, Tooltip, UnstyledButton } from "@mantine/core";
import { ArchiveIcon, ArchiveRestoreIcon, ArrowLeftIcon, SearchIcon, TrashIcon, XIcon } from "lucide-react";
import { useMemo, useState, type ReactElement } from "react";
import { chatPlaceholderTitle } from "@shared/thread-title";
import { notify } from "@/lib/notify";
import { threadActivity, timestampMs } from "@/runtime/thread-activity";
import { PendingIndicator } from "./assistant-ui/elements/pending-indicator";
import { useSettingsNavigation } from "./settings-navigation-context";
import { useDeleteChat } from "./use-delete-chat";
import styles from "./ArchivePage.module.css";

const messageDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type Chat = { id: string; title: string };

function ArchiveActions({ id, title, detail = false }: Chat & { detail?: boolean }): ReactElement {
  const aui = useAui();
  const deleteChat = useDeleteChat();
  const { openArchive } = useSettingsNavigation();
  const [restoring, setRestoring] = useState(false);

  const restore = async (): Promise<void> => {
    setRestoring(true);
    try {
      await aui.threads.item({ id }).unarchive();
      notify({ message: "Chat restored", tone: "success" });
    } catch {
      notify({ message: "Could not restore the chat. Please try again.", tone: "error" });
    } finally {
      setRestoring(false);
    }
  };

  return (
    <Group gap={4} wrap="nowrap">
      <Tooltip label="Restore to sidebar">
        <Button
          size="xs"
          variant={detail ? "light" : "subtle"}
          aria-label={"Restore " + title}
          leftSection={<ArchiveRestoreIcon size={15} aria-hidden />}
          loading={restoring}
          onClick={restore}
        >
          Restore
        </Button>
      </Tooltip>
      <Tooltip label="Delete chat">
        <ActionIcon
          variant="subtle"
          color="var(--destructive)"
          aria-label={"Delete " + title}
          disabled={restoring}
          onClick={() => deleteChat(id, title, detail ? openArchive : undefined)}
        >
          <TrashIcon size={16} aria-hidden />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}

export function ArchivedChatFooter(): ReactElement | null {
  const { openArchive, chatHidden } = useSettingsNavigation();
  const id = useAuiState((s) => s.threads.mainThreadId);
  const title = useAuiState((s) => s.threads.threadItems.find((item) => item.id === id)?.title);
  if (chatHidden) return null;
  return (
    <Group className={styles.footer} justify="space-between" gap="xs">
      <Button size="xs" variant="subtle" leftSection={<ArrowLeftIcon size={15} aria-hidden />} onClick={openArchive}>
        All archived chats
      </Button>
      <ArchiveActions key={id} id={id} title={title || chatPlaceholderTitle(id)} detail />
    </Group>
  );
}

function ArchiveResults({ search }: { search: string }): ReactElement {
  const { openSavedChat } = useSettingsNavigation();
  const loading = useAuiState((s) => s.threads.isLoading);
  const ids = useAuiState((s) => s.threads.archivedThreadIds);
  const items = useAuiState((s) => s.threads.threadItems);
  const sorted = useMemo(() => {
    const byId = new Map(items.map((item) => [item.id, item] as const));
    return ids
      .map((id) => {
        const item = byId.get(id);
        const live = threadActivity(id);
        const at = Math.max(timestampMs(item?.lastMessageAt), live?.at ?? 0);
        const saved = item?.custom?.messageCount;
        const count = Math.max(typeof saved === "number" ? saved : 0, live?.count ?? 0);
        return { id, title: item?.title?.trim() || chatPlaceholderTitle(id), at, count };
      })
      .sort((a, b) => b.at - a.at);
  }, [ids, items]);

  if (loading) return <PendingIndicator label="Loading archive" />;
  const query = search.trim().toLowerCase();
  const chats = query ? sorted.filter(({ title }) => title.toLowerCase().includes(query)) : sorted;
  if (!chats.length) {
    return (
      <div className={styles.empty} role="status">
        {ids.length ? <SearchIcon size={24} aria-hidden /> : <ArchiveIcon size={24} aria-hidden />}
        <Text size="sm">{ids.length ? "No archived chats match your search." : "No archived chats yet."}</Text>
      </div>
    );
  }

  return (
    <ul className={styles.list} aria-label="Archived chats">
      {chats.map(({ id, title, at, count }) => (
        <li key={id} className={styles.row}>
          <UnstyledButton className={styles.chat} aria-label={title} title={title} onClick={() => openSavedChat(id)}>
            <Text size="sm" fw={500} truncate>
              {title}
            </Text>
            <Text size="xs" c="dimmed" truncate>
              {at > 0 && messageDate.format(at) + " · "}
              {count} {count === 1 ? "message" : "messages"}
            </Text>
          </UnstyledButton>
          <ArchiveActions id={id} title={title} />
        </li>
      ))}
    </ul>
  );
}

export function ArchivePage(): ReactElement | null {
  const { archiveOpened } = useSettingsNavigation();
  const [search, setSearch] = useState("");
  if (!archiveOpened) return null;
  return (
    <section className={styles.page} aria-label="Archive">
      <TextInput
        autoFocus
        aria-label="Search archived chats"
        placeholder="Search archived chats"
        leftSection={<SearchIcon size={16} aria-hidden />}
        value={search}
        onChange={(event) => setSearch(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setSearch("");
        }}
        rightSection={
          search ? (
            <ActionIcon variant="subtle" size="sm" aria-label="Clear archive search" onClick={() => setSearch("")}>
              <XIcon size={14} aria-hidden />
            </ActionIcon>
          ) : null
        }
      />
      <ArchiveResults search={search} />
    </section>
  );
}

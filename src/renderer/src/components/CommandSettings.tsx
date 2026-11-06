import { useSettingsSession } from "@/hooks/settings-session-context";
import { useSettingsDraft } from "@/hooks/use-settings-draft";
import { useSettingsResource } from "@/hooks/use-settings-resource";
import { Button, Group, NavLink, Stack, Text } from "@mantine/core";
import { useLocalStorage } from "@mantine/hooks";
import { type CommandSettings as CommandSettingsData } from "@shared/commands";
import {
  AppWindowIcon,
  BookmarkIcon,
  FolderIcon,
  FolderOpenIcon,
  ListTreeIcon,
  Settings2Icon,
  TerminalIcon,
  type LucideIcon,
} from "lucide-react";
import { useDeferredValue, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import styles from "./ActionsSettings.module.css";
import { CommandTable } from "./CommandTable";
import { EntityCommandSettings } from "./EntityCommandSettings";
import { MemorySettings } from "./MemorySettings";
import { useSettingsNavigation } from "./settings-navigation-context";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { SettingsLoading } from "./SettingsLoading";
import { StatusMessage } from "./StatusMessage";

const MODULES: Record<string, { title: string; icon: LucideIcon }> = {
  general: { title: "All commands", icon: ListTreeIcon },
  memory: { title: "Memories", icon: BookmarkIcon },
  files: { title: "Files", icon: FolderIcon },
  software: { title: "Applications", icon: AppWindowIcon },
  projects: { title: "Projects", icon: FolderOpenIcon },
  environment: { title: "Environment", icon: Settings2Icon },
};

export function CommandSettings({ history, files }: { history?: ReactNode; files?: ReactNode }): ReactElement {
  const { module: selected, selectModule } = useSettingsNavigation();
  const session = useSettingsSession();
  const [epochs, setEpochs] = useSettingsDraft<Record<string, number>>("commands/epochs", {});
  const resetAliases = async (ids: string[]): Promise<void> => {
    for (const id of ids) await session.resetAutosaves(`command-alias/${id}/`);
  };
  const [settingsOpen, setSettingsOpen] = useLocalStorage({
    key: "verbo:command-settings:settings-open",
    defaultValue: true,
    getInitialValueInEffect: false,
  });
  const [commandsOpen, setCommandsOpen] = useLocalStorage({
    key: "verbo:command-settings:commands-open",
    defaultValue: false,
    getInitialValueInEffect: false,
  });
  const {
    data,
    error,
    loading,
    reload: load,
  } = useSettingsResource<CommandSettingsData>(
    "commands/catalogue",
    () => window.verbo.commands.settings(),
    selected === "general" || commandsOpen,
  );
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [selected]);
  const modules = Object.entries(MODULES)
    .filter(([id]) => id !== "general")
    .map(([id]) => ({ id, description: data?.nodes.find((node) => node.id === id)?.description ?? "" }));
  const moduleId = useDeferredValue(selected, null);
  const { title, icon: Icon } = MODULES[moduleId ?? "general"] ?? {
    title: moduleId ?? "",
    icon: TerminalIcon,
  };
  const count = data?.nodes.filter((node) => moduleId === "general" || node.id === moduleId || node.id.startsWith(`${moduleId}.`)).length;

  const restored = (id: string): void => {
    for (const node of data?.nodes ?? []) if (node.id === id || node.id.startsWith(`${id}.`)) session.clear(`command-alias/${node.id}/`);
    setEpochs((previous) => ({
      ...previous,
      ...Object.fromEntries(
        (data?.nodes ?? [])
          .filter((node) => node.id === id || node.id.startsWith(`${id}.`))
          .map((node) => [node.id, (previous[node.id] ?? 0) + 1]),
      ),
    }));
  };
  const select = (id: string): void => {
    selectModule(id);
    contentRef.current?.scrollTo({ top: 0 });
  };
  return (
    <div className={styles.commandsLayout}>
      <nav aria-label="Command modules" className={styles.commandsNav}>
        {[{ id: "general" }, ...modules].map((module) => {
          const { title, icon: Icon } = MODULES[module.id] ?? {
            title: module.id,
            icon: TerminalIcon,
          };
          return (
            <NavLink
              component="button"
              type="button"
              key={module.id}
              className={styles.moduleLink}
              leftSection={<Icon size={16} aria-hidden />}
              label={title}
              active={selected === module.id}
              aria-current={selected === module.id ? "page" : undefined}
              onClick={(event) => {
                select(module.id);
                event.currentTarget.scrollIntoView({
                  block: "nearest",
                  inline: "nearest",
                });
              }}
            />
          );
        })}
      </nav>
      <div ref={contentRef} className={styles.commandsContent}>
        {loading && data ? <SettingsLoading label="Refreshing commands…" /> : null}
        {error ? (
          <StatusMessage display="outline" size="sm" tone="error">
            Commands could not be loaded.
            <Button variant="subtle" size="xs" onClick={() => void load()}>
              Retry loading commands
            </Button>
          </StatusMessage>
        ) : null}
        {moduleId !== selected ? (
          <SettingsLoading label="Loading settings…" />
        ) : (
          <Stack key={moduleId} gap="md" aria-label={`${MODULES[moduleId ?? "general"]?.title ?? moduleId} settings`}>
            <Group className={styles.moduleHeading} justify="space-between" align="flex-start">
              <Stack gap={4} className={styles.moduleIntroduction}>
                <Group gap="sm" wrap="nowrap">
                  <Icon size={20} aria-hidden className={styles.moduleIcon} />
                  <Text component="h3" size="lg" fw={500} m={0}>
                    {moduleId === "general" ? "All commands" : title}
                  </Text>
                </Group>
                <Text size="sm" c="dimmed">
                  {moduleId === "general"
                    ? "Manage command aliases across every module."
                    : modules.find((module) => module.id === moduleId)?.description}
                </Text>
              </Stack>
              {count !== undefined ? (
                <Text size="xs" c="dimmed" className={styles.moduleCount}>
                  {count} {count === 1 ? "command" : "commands"}
                </Text>
              ) : null}
            </Group>
            {moduleId === "general" ? (
              <>
                {data ? (
                  <CommandTable data={data} reload={load} resetAliases={resetAliases} epochs={epochs} onRestored={restored} />
                ) : (
                  <SettingsLoading label="Loading commands…" />
                )}
                {history}
              </>
            ) : (
              <>
                {["memory", "files", "software", "projects"].includes(moduleId ?? "") ? (
                  <SettingsDisclosure
                    title={
                      <Group component="span" gap="xs" wrap="nowrap">
                        <Settings2Icon size={16} aria-hidden />
                        <span>Other settings</span>
                      </Group>
                    }
                    open={settingsOpen}
                    onOpenChange={setSettingsOpen}
                  >
                    {moduleId === "memory" ? <MemorySettings /> : null}
                    {moduleId === "files" ? files : null}
                    {moduleId === "projects" || moduleId === "software" ? <EntityCommandSettings module={moduleId} /> : null}
                  </SettingsDisclosure>
                ) : null}
                <SettingsDisclosure
                  title={
                    <Group component="span" gap="xs" wrap="nowrap">
                      <TerminalIcon size={16} aria-hidden />
                      <span>Commands</span>
                    </Group>
                  }
                  open={commandsOpen}
                  onOpenChange={setCommandsOpen}
                >
                  {data ? (
                    <CommandTable
                      moduleId={moduleId ?? undefined}
                      data={data}
                      reload={load}
                      resetAliases={resetAliases}
                      epochs={epochs}
                      onRestored={restored}
                    />
                  ) : (
                    <SettingsLoading label="Loading commands…" />
                  )}
                </SettingsDisclosure>
              </>
            )}
          </Stack>
        )}
      </div>
    </div>
  );
}

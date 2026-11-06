import { SettingsLoading } from "./SettingsLoading";
import type { ActionsOverview } from "@shared/actions-overview";
import { Text } from "@mantine/core";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { CommandSettings } from "./CommandSettings";
import { StatusMessage } from "./StatusMessage";
import { SettingsDisclosure } from "./SettingsDisclosure";
import styles from "./ActionsSettings.module.css";
import { useSettingsDraft } from "@/hooks/use-settings-draft";

export function ActionsSettings({ files }: { files?: ReactNode }): ReactElement {
  return <CommandSettings history={<RecentActions />} files={files} />;
}

function RecentActions(): ReactElement {
  const [opened, setOpened] = useSettingsDraft("commands/history-open", false);
  const [overview, setOverview] = useState<ActionsOverview | null>(null);
  const [error, setError] = useState("");
  // The overview is expensive to build, so load it only while the disclosure is open.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    void window.verbo.actions
      .overview("history")
      .then((next) => {
        if (!cancelled) {
          setOverview(next);
          setError("");
        }
      })
      .catch(() => {
        if (!cancelled) setError("Could not load recent actions.");
      });
    return () => {
      cancelled = true;
    };
  }, [opened]);
  const history = overview?.history.slice(0, 12) ?? [];
  return (
    <SettingsDisclosure title="Recent actions" open={opened} onOpenChange={setOpened}>
      {error ? (
        <StatusMessage display="plain" tone="error">
          {error}
        </StatusMessage>
      ) : !overview ? (
        <SettingsLoading label="Loading recent actions…" />
      ) : (
        <>
          {history.length === 0 ? (
            <Text size="sm">No recent actions.</Text>
          ) : (
            <ul className={styles.history}>
              {history.map((entry) => (
                <li className={styles.entry} key={`${entry.createdAt}-${entry.actionId}`}>
                  <Text className={entry.status === "error" || entry.status === "partial" ? styles.error : undefined} size="sm">
                    {entry.actionId}
                    {entry.code ? ` (${entry.code})` : ""} · {entry.status}
                  </Text>
                  <Text size="xs">{entry.summary}</Text>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </SettingsDisclosure>
  );
}

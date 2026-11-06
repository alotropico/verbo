import { useConfirmation } from "./confirmation-context";
import { SettingsLoading } from "./SettingsLoading";
import { Button, Group, SimpleGrid, Stack, Switch, Text } from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import type { DiagnosticSettingsPatch, DiagnosticStatus } from "@shared/diagnostic-settings";
import { SettingsSection } from "./SettingsSection";
import { ChoiceInput } from "./ChoiceInput";
import { StatusMessage } from "./StatusMessage";
import { useSettingsAutosave, useSettingsDraft } from "@/hooks/use-settings-draft";
import { startPresentationPoll } from "@/runtime/presentation-poll";
import { AutosaveStatus } from "./AutosaveStatus";

export function DiagnosticSettings(): ReactElement {
  const confirm = useConfirmation();
  const [status, setStatus] = useState<DiagnosticStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useSettingsDraft<DiagnosticSettingsPatch>("diagnostics/draft", {});
  const autosave = useSettingsAutosave<DiagnosticSettingsPatch>(
    "diagnostics/save",
    async (patch) => {
      const saved = await window.verbo.diagnostics.configure(patch);
      setStatus(saved);
      setDraft((current) => {
        const remaining = { ...current };
        for (const key of Object.keys(patch) as (keyof DiagnosticSettingsPatch)[]) if (remaining[key] === patch[key]) delete remaining[key];
        return remaining;
      });
    },
    (previous, next) => ({ ...previous, ...next }),
  );
  const refresh = (): void => {
    setError("");
    void window.verbo.diagnostics
      .status()
      .then(setStatus)
      .catch(() => setError("Could not read diagnostic settings."));
  };
  useEffect(() => {
    return startPresentationPoll({
      read: () => window.verbo.diagnostics.status(),
      publish: setStatus,
      visible: () => document.visibilityState !== "hidden",
      visibilityEvents: document,
      intervalMs: 30_000,
      onError: () => setError("Could not read diagnostic settings."),
    });
  }, []);
  const change = (patch: DiagnosticSettingsPatch): void => {
    setError("");
    setNotice("");
    setDraft((current) => ({ ...current, ...patch }));
    autosave.controller.schedule(patch);
  };
  const clear = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await autosave.controller.reset();
      const result = await window.verbo.diagnostics.clear();
      setDraft({});
      setStatus(result);
      setNotice(
        `Cleared ${result.deletedRows} diagnostic records. Conversations and execution stories were kept.${result.protectedTurns ? " Active runs were kept." : ""}`,
      );
    } catch {
      setError("Could not clear diagnostics. Retry when storage is available.");
    } finally {
      setBusy(false);
    }
  };
  const choices = (values: number[], current: number, label: (value: number) => string): { value: string; label: string }[] =>
    [...new Set([...values, current])].sort((a, b) => a - b).map((value) => ({ value: String(value), label: label(value) }));
  return (
    <SettingsSection
      title="Diagnostics"
      description="Credentials are redacted and image payloads omitted by default. Ordinary messages and note text remain sensitive local diagnostic data. Cleanup preserves conversations and their execution stories."
    >
      <Stack gap="sm">
        {error ? (
          <StatusMessage display="outline" tone="error">
            {error}{" "}
            <Button size="compact-xs" onClick={refresh}>
              Retry
            </Button>
          </StatusMessage>
        ) : null}
        {notice ? <Text size="sm">{notice}</Text> : null}
        {status?.issue ? (
          <StatusMessage display="outline" tone="warning">
            {status.issue}
          </StatusMessage>
        ) : null}
        {status ? (
          <>
            <Text size="sm">
              {(status.payloadBytes / 1_000_000).toFixed(1)} MB of diagnostic payloads across {status.diagnosticTurns} runs. Cleared
              database space is reusable.
            </Text>
            {status.overLimit ? (
              <StatusMessage display="outline" tone="warning">
                Active runs currently prevent complete cleanup. New detail capture is bounded until space is available.
              </StatusMessage>
            ) : null}
            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <ChoiceInput
                label="Keep diagnostics"
                data={choices(
                  [1, 7, 30, 90],
                  draft.retentionDays ?? status.settings.retentionDays,
                  (value) => `${value} day${value === 1 ? "" : "s"}`,
                )}
                disabled={busy}
                allowDeselect={false}
                value={String(draft.retentionDays ?? status.settings.retentionDays)}
                onChange={(value) => {
                  if (value) void change({ retentionDays: Number(value) });
                }}
              />
              <ChoiceInput
                label="Diagnostic storage limit"
                data={choices(
                  [50_000_000, 100_000_000, 500_000_000, 1_000_000_000],
                  draft.maxBytes ?? status.settings.maxBytes,
                  (value) => `${value / 1_000_000} MB`,
                )}
                disabled={busy}
                allowDeselect={false}
                value={String(draft.maxBytes ?? status.settings.maxBytes)}
                onChange={(value) => {
                  if (value) void change({ maxBytes: Number(value) });
                }}
              />
            </SimpleGrid>
            <Switch
              label="Record exact diagnostics for 15 minutes"
              checked={draft.exactCapture ?? status.capturePolicy === "exact"}
              disabled={busy}
              description="Includes unredacted requests, responses and images on disk. Standard views and exports remain redacted. Exact records follow the same retention limits."
              onChange={(event) => {
                void change({ exactCapture: event.currentTarget.checked });
              }}
            />
            {status.capturePolicy === "exact" ? (
              <Text size="sm">Exact recording ends at {new Date(status.settings.exactCaptureUntil!).toLocaleTimeString()}.</Text>
            ) : null}
            <Group>
              <Button
                variant="outline"
                color="red"
                loading={busy}
                onClick={() =>
                  void confirm({
                    title: "Clear saved diagnostics?",
                    message: "Permanently delete saved diagnostic records? Conversations, execution stories and active runs will be kept.",
                    confirmLabel: "Clear diagnostics",
                    destructive: true,
                    onConfirm: clear,
                  })
                }
              >
                Clear saved diagnostics
              </Button>
            </Group>
          </>
        ) : !error ? (
          <SettingsLoading label="Loading diagnostic settings…" />
        ) : null}
        <AutosaveStatus state={autosave.state} retry={() => autosave.controller.retry()} />
      </Stack>
    </SettingsSection>
  );
}

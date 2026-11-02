import { Button, Group, Stack, Switch, Text } from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import type { DiagnosticSettingsPatch, DiagnosticStatus } from "@shared/diagnostic-settings";
import { SettingsSection } from "./SettingsSection";
import { ChoiceInput } from "./ChoiceInput";
import { StatusMessage } from "./StatusMessage";

export function DiagnosticSettings(): ReactElement {
  const [status, setStatus] = useState<DiagnosticStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = (): void => {
    setError("");
    void window.verbo.diagnostics
      .status()
      .then(setStatus)
      .catch(() => setError("Could not read diagnostic settings."));
  };
  useEffect(() => {
    let cancelled = false;
    const read = (): void => {
      void window.verbo.diagnostics
        .status()
        .then((next) => {
          if (!cancelled) setStatus(next);
        })
        .catch(() => {
          if (!cancelled) setError("Could not read diagnostic settings.");
        });
    };
    read();
    const timer = setInterval(read, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  const change = async (patch: DiagnosticSettingsPatch): Promise<void> => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setStatus(await window.verbo.diagnostics.configure(patch));
    } catch {
      setError("Could not save diagnostic settings. Your last saved policy remains in effect.");
    } finally {
      setBusy(false);
    }
  };
  const clear = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const result = await window.verbo.diagnostics.clear();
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
            <ChoiceInput
              label="Keep diagnostics"
              data={choices([1, 7, 30, 90], status.settings.retentionDays, (value) => `${value} day${value === 1 ? "" : "s"}`)}
              disabled={busy}
              allowDeselect={false}
              value={String(status.settings.retentionDays)}
              onChange={(value) => {
                if (value) void change({ retentionDays: Number(value) });
              }}
            />
            <ChoiceInput
              label="Diagnostic storage limit"
              data={choices(
                [50_000_000, 100_000_000, 500_000_000, 1_000_000_000],
                status.settings.maxBytes,
                (value) => `${value / 1_000_000} MB`,
              )}
              disabled={busy}
              allowDeselect={false}
              value={String(status.settings.maxBytes)}
              onChange={(value) => {
                if (value) void change({ maxBytes: Number(value) });
              }}
            />
            <Switch
              label="Record exact diagnostics for 15 minutes"
              checked={status.capturePolicy === "exact"}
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
              <Button variant="default" disabled={busy} onClick={() => void clear()}>
                Clear saved diagnostics
              </Button>
            </Group>
          </>
        ) : !error ? (
          <Text size="sm" c="dimmed">
            Loading diagnostic settings…
          </Text>
        ) : null}
      </Stack>
    </SettingsSection>
  );
}

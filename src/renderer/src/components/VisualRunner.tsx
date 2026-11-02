import { useEffect, useRef, useState, type ReactElement } from "react";
import { useAui } from "@assistant-ui/react";
import { Alert, Badge, Button, Group, Select, Stack, Text } from "@mantine/core";
import { PLATFORM_SCENARIO, visualRunActive, type VisualRun, type VisualRunnerInfo } from "@shared/visual-runner";
import { submitVisualRun } from "@/runtime/visual-runner-submit";
import { Thread } from "./assistant-ui/elements/thread.aui";
import { WindowControls } from "./WindowControls";
import styles from "./VisualRunner.module.css";

function RunnerWelcome(): ReactElement {
  return (
    <Stack align="center" gap="sm" p="xl">
      <Text size="xl" fw={600}>
        Ready when you are
      </Text>
      <Text c="dimmed" ta="center">
        Run submits the predefined request into this real chat.
      </Text>
    </Stack>
  );
}
function RunnerFooter(): ReactElement {
  return (
    <Text size="xs" c="dimmed" ta="center" p="md">
      Predefined prompts only · Use Stop above to cancel the owned run.
    </Text>
  );
}
const threadComponents = { Welcome: RunnerWelcome, Footer: RunnerFooter };

export function VisualRunner(): ReactElement {
  const aui = useAui();
  const currentAui = useRef(aui);
  useEffect(() => {
    currentAui.current = aui;
  }, [aui]);
  const [info, setInfo] = useState<VisualRunnerInfo | null>(null);
  const [run, setRun] = useState<VisualRun | null>(null);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    window.verbo.runner
      .info()
      .then(setInfo)
      .catch((value: unknown) => setError(String(value)));
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      window.verbo.runner
        .snapshot()
        .then((value) => {
          if (mounted.current) setRun(value);
        })
        .catch((value: unknown) => {
          if (mounted.current) setError(String(value));
        })
        .finally(() => {
          polling = false;
        });
    }, 350);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, []);
  const start = async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError("");
    try {
      const owned = await window.verbo.runner.start(PLATFORM_SCENARIO.id);
      setRun(owned);
      await submitVisualRun(
        owned,
        () => ({
          switchThread: (id) => currentAui.current.threads.switchToThread(id),
          state: () => ({
            remoteId: currentAui.current.threadListItem.getState().remoteId,
            loading: currentAui.current.thread.getState().isLoading,
            running: currentAui.current.thread.getState().isRunning,
            messages: currentAui.current.thread.getState().messages.length,
          }),
          setText: (text) => currentAui.current.composer.setText(text),
          send: () => currentAui.current.composer.send(),
        }),
        async () => (await window.verbo.runner.snapshot(owned.id))?.state === "ready",
      );
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };
  const stop = async (): Promise<void> => {
    if (!run) return;
    try {
      setRun(await window.verbo.runner.stop({ runId: run.id, ...(run.turnId ? { turnId: run.turnId } : {}) }));
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    }
  };
  const active = visualRunActive(run);
  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <Text fw={600} size="sm">
          Verbo · Scenario runner
        </Text>
        <WindowControls />
      </header>
      <section className={styles.controls} aria-label="Scenario controls">
        <Group justify="space-between" align="end" wrap="wrap">
          <Select
            label="Scenario"
            data={[{ value: PLATFORM_SCENARIO.id, label: PLATFORM_SCENARIO.title }]}
            value={PLATFORM_SCENARIO.id}
            allowDeselect={false}
            disabled={active || starting}
          />
          <Group gap="sm">
            <Badge variant="light">Live local model</Badge>
            <Button onClick={() => void start()} disabled={!info || active || starting}>
              Run
            </Button>
            <Button
              variant="default"
              onClick={() => void stop()}
              disabled={!active || run?.state === "saving" || run?.state === "stopping"}
            >
              Stop
            </Button>
          </Group>
        </Group>
        <Text size="xs" c="dimmed">
          {PLATFORM_SCENARIO.requirements} {info?.model}
        </Text>
        <Text size="xs">Expected: {PLATFORM_SCENARIO.expected}</Text>
        <Text size="sm" role="status">
          {run
            ? `${run.state} · ${run.phase} · ${run.modelCalls} model calls · ${run.receiptIds.length} platform receipts`
            : "Idle · No service or model request starts until Run."}
        </Text>
        {run?.summary && <Text size="sm">{run.summary}</Text>}
        {error && (
          <Alert color="red" title="Runner needs attention">
            {error}
          </Alert>
        )}
      </section>
      <main className={styles.chat}>
        <Thread components={threadComponents} autoFocus={false} />
      </main>
    </div>
  );
}

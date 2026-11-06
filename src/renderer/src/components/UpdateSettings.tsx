import { Anchor, Button, Group, Progress, Stack, Text } from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import { RELEASE_DOWNLOADS_URL, UpdatePhase, type UpdateAction, type UpdateSnapshot } from "@shared/updates";
import { useSettingsSession } from "@/hooks/settings-session-context";
import { SettingsSection } from "./SettingsSection";

export function UpdateSettings(): ReactElement {
  const session = useSettingsSession();
  const [snapshot, setSnapshot] = useState<UpdateSnapshot | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let active = true,
      received = false;
    const stop = window.verbo.updates.onChanged((next) => {
      received = true;
      if (active) setSnapshot(next);
    });
    void window.verbo.updates
      .snapshot()
      .then((next) => {
        if (active && !received) setSnapshot(next);
      })
      .catch(() => {
        if (active) setError("Could not load update status.");
      });
    return () => {
      active = false;
      stop();
    };
  }, []);
  const act = async (action: UpdateAction): Promise<void> => {
    setPending(true);
    setError("");
    try {
      if (action === "install") await session.flushAndAssertSaved();
      setSnapshot(await window.verbo.updates.act(action));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the update request.");
    } finally {
      setPending(false);
    }
  };
  return (
    <SettingsSection title="Updates" description={snapshot ? `Verbo ${snapshot.version}` : "Loading update status…"}>
      <Stack>
        {snapshot ? <Text role="status">{snapshot.message}</Text> : null}
        {error ? <Text role="alert">{error}</Text> : null}
        {snapshot?.phase === UpdatePhase.Downloading ? (
          <Progress value={snapshot.progress ?? 0} aria-label="Update download progress" />
        ) : null}
        <Group>
          <Button disabled={pending || !snapshot?.canCheck} onClick={() => void act("check")}>
            Check for updates
          </Button>
          {snapshot?.canDownload ? (
            <Button disabled={pending} onClick={() => void act("download")}>
              Download {snapshot.availableVersion}
            </Button>
          ) : null}
          {snapshot?.canInstall ? (
            <Button disabled={pending} onClick={() => void act("install")}>
              Restart and install
            </Button>
          ) : null}
          <Anchor href={RELEASE_DOWNLOADS_URL} target="_blank" rel="noreferrer">
            Release downloads
          </Anchor>
        </Group>
      </Stack>
    </SettingsSection>
  );
}

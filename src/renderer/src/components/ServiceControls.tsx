import { Button, Loader, Popover, Text } from "@mantine/core";
import { ChoiceInput } from "./ChoiceInput";
import { useEffect, useState, type ReactElement } from "react";
import { useConfirmation } from "./confirmation-context";
import { StatusMessage } from "./StatusMessage";
import styles from "./ServiceControls.module.css";
import { startPresentationPoll } from "@/runtime/presentation-poll";

type ServiceView = {
  name: "ollama" | "voice" | "web";
  state: "stopped" | "starting" | "ready" | "error";
  owned: boolean;
  reused: boolean;
  detail: string;
  error: string | null;
  suppressed: boolean;
};

type Snapshot = { ollama: ServiceView; voice: ServiceView; web?: ServiceView };

function dotClass(state: ServiceView["state"]): string {
  if (state === "ready") return styles.ready;
  if (state === "error") return styles.error;
  return styles.stopped;
}

export function ServiceControls(): ReactElement {
  const [services, setServices] = useState<Snapshot | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [gpu, setGpu] = useState<number | "idle">();
  const confirm = useConfirmation();
  const [error, setError] = useState("");
  const [open, setOpen] = useState<null | "ollama" | "voice">(null);
  const [pending, setPending] = useState<null | "ollama" | "voice">(null);

  useEffect(() => {
    let initial = true;
    return startPresentationPoll({
      read: () => {
        // Keep the configured name visible when Ollama is offline, without rereading it on every poll.
        const settings = initial ? window.verbo.settings.get() : Promise.resolve(null);
        initial = false;
        return Promise.all([window.verbo.services.snapshot(), window.verbo.ollama.status(), settings]);
      },
      publish: ([next, status, settings]) => {
        setServices(next);
        if (settings) setModel(settings.settings.model);
        setGpu(status.ok ? status.gpuPercent : undefined);
        if (status.ok) {
          setModels(status.models);
          setModel(status.configuredModel);
        }
      },
      visible: () => document.visibilityState !== "hidden",
      visibilityEvents: document,
      intervalMs: 15000,
    });
  }, []);

  const ollama = services?.ollama;
  const voice = services?.voice;
  const placement = ollama?.state !== "ready" || gpu === undefined ? undefined
    : gpu === "idle" ? "Model unloaded"
    : gpu === 100 ? "100% GPU"
    : gpu === 0 ? "100% CPU"
    : gpu + "% GPU · " + (100 - gpu) + "% CPU";
  const cpuFallback = !!placement && typeof gpu === "number" && gpu < 100;

  const run = (
    name: "ollama" | "voice",
    action: () => Promise<
      { ok: false; summary: string } | { ok: true } | ServiceView
    >,
  ): void => {
    setOpen(null);
    setError("");
    setPending(name);
    void action()
      .then(async (result) => {
        setServices(await window.verbo.services.snapshot());
        if ("ok" in result && !result.ok) throw new Error(result.summary);
      })
      .catch((cause: unknown) =>
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not change the service.",
        ),
      )
      .finally(() => {
        setPending((current) => (current === name ? null : current));
      });
  };

  const indicator = (name: "ollama" | "voice", state?: ServiceView["state"]): ReactElement =>
    pending === name || !state || state === "starting" ? (
      <Loader size={10} color="currentColor" aria-hidden />
    ) : (
      <span className={[styles.dot, dotClass(state)].join(" ")} aria-hidden />
    );

  return (
    <div className={styles.group}>
      {error ? (
        <StatusMessage tone="error" display="plain" size="xs">
          {error}
        </StatusMessage>
      ) : null}
      <Popover
        opened={open === "ollama"}
        onChange={(next) => {
          if (!next)
            setOpen((current) => (current === "ollama" ? null : current));
        }}
        position="bottom-end"
        width={280}
      >
        <Popover.Target>
          <Button
            type="button"
            size="compact-xs"
            variant="subtle"
            classNames={{
              label: styles.statusLabel,
              root: styles.statusButton,
            }}
            onClick={() =>
              setOpen((current) => (current === "ollama" ? null : "ollama"))
            }
            title={placement}
            aria-label={`Ollama ${ollama?.state ?? "loading"}. Model ${model || "unset"}`}
            leftSection={indicator("ollama", ollama?.state)}
          >
            {model || "Model"}{cpuFallback ? " · CPU" : ""}
          </Button>
        </Popover.Target>
        <Popover.Dropdown>
          <div className={styles.panel}>
            <Text size="sm">{ollama?.detail ?? "Checking Ollama."}</Text>
            {cpuFallback ? (
              <StatusMessage tone="warning" size="xs">
                {placement}. CPU use can slow replies. Free GPU memory before reloading the model.
              </StatusMessage>
            ) : placement ? <Text size="xs">{placement}</Text> : null}
            <ChoiceInput
              label="Model"
              data={models}
              value={model}
              onChange={(value) => {
                if (!value) return;
                setModel(value);
                setGpu(undefined);
                void window.verbo.settings
                  .patch({ model: value })
                  .then((saved) =>
                    window.dispatchEvent(
                      new CustomEvent("verbo:settings-changed", {
                        detail: saved,
                      }),
                    ),
                  )
                  .catch(() => setError("Could not save the model."));
              }}
            />
            {ollama?.state === "ready" ? (
              <Button
                size="xs"
                variant="default"
                onClick={() => {
                  setOpen(null);
                  void confirm({
                    title: "Stop Ollama?",
                    message: ollama.reused
                      ? "This service may be serving other programs. Stop it?"
                      : "The current reply will stop.",
                    confirmLabel: "Stop Ollama",
                    onConfirm: async () => {
                      const result = await window.verbo.services.stop("ollama");
                      if ("ok" in result && !result.ok)
                        throw new Error(result.summary);
                      setServices(await window.verbo.services.snapshot());
                    },
                  });
                }}
              >
                Stop
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                onClick={() =>
                  run("ollama", () => window.verbo.services.start("ollama"))
                }
              >
                Start
              </Button>
            )}
          </div>
        </Popover.Dropdown>
      </Popover>
      <Popover
        opened={open === "voice"}
        onChange={(next) => {
          if (!next)
            setOpen((current) => (current === "voice" ? null : current));
        }}
        position="bottom-end"
        width={280}
      >
        <Popover.Target>
          <Button
            type="button"
            size="compact-xs"
            variant="subtle"
            classNames={{
              label: styles.statusLabel,
              root: styles.statusButton,
            }}
            onClick={() =>
              setOpen((current) => (current === "voice" ? null : "voice"))
            }
            aria-label={`Voice ${voice?.state ?? "loading"}`}
            leftSection={indicator("voice", voice?.state)}
          >
            Voice
          </Button>
        </Popover.Target>
        <Popover.Dropdown>
          <div className={styles.panel}>
            <Text size="sm">
              {voice?.detail ?? "Voice has not been started."}
            </Text>
            <Text size="xs">
              Service status is separate from the microphone session.
            </Text>
            {voice?.state === "ready" ? (
              <Button
                size="xs"
                variant="default"
                onClick={() => {
                  setOpen(null);
                  void confirm({
                    title: "Stop voice?",
                    message: voice.reused
                      ? "This service may be serving other programs. Stop it?"
                      : "The current voice session will stop.",
                    confirmLabel: "Stop voice",
                    onConfirm: async () => {
                      const result = await window.verbo.services.stop("voice");
                      if ("ok" in result && !result.ok)
                        throw new Error(result.summary);
                      setServices(await window.verbo.services.snapshot());
                    },
                  });
                }}
              >
                Stop
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                onClick={() =>
                  run("voice", () => window.verbo.services.start("voice"))
                }
              >
                Start
              </Button>
            )}
          </div>
        </Popover.Dropdown>
      </Popover>
    </div>
  );
}

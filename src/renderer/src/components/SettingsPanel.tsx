import { RolePromptSettings } from "./RolePromptSettings";
import { UpdateSettings } from "./UpdateSettings";
import { SettingsLoading } from "./SettingsLoading";
import { ActionIcon, Group, SimpleGrid, Stack, Switch, Tabs, Text } from "@mantine/core";
import {
  ArrowLeftIcon,
  BookmarkIcon,
  BrainCircuitIcon,
  MicIcon,
  TerminalIcon,
  GlobeIcon,
  Volume2Icon,
  DownloadIcon,
} from "lucide-react";
import { useDeferredValue, useEffect, useRef, useState, type ReactElement } from "react";
import { CODING_MODEL, FALLBACK_MODEL } from "@shared/models";
import { inferenceRoles, type ChatSettings, type InferenceRole } from "@shared/config";
import { contextChoices, type SettingsRecovery } from "@shared/settings-recovery";
import { VOICE_SETTINGS_EVENT, type VoiceSettings } from "@shared/voice-settings";
import { useSettingsAutosave, useSettingsDraft, useSettingsRef } from "@/hooks/use-settings-draft";
import { useSettingsSession } from "@/hooks/settings-session-context";
import { useAdvancedExport, writeAdvancedExport } from "@/runtime/advanced-export";
import { DiagnosticSettings } from "./DiagnosticSettings";
import { ChoiceInput } from "./ChoiceInput";
import { SettingsLabel } from "./SettingsLabel";
import { SettingsSection } from "./SettingsSection";
import { SettingsSlider } from "./SettingsSlider";
import { ListeningSettings, SpeechSettings } from "./VoiceSettings";
import { ActionsSettings } from "./ActionsSettings";
import { WebSettings } from "./WebSettings";
import { FileSettings } from "./FileSettings";
import { AutosaveStatus } from "./AutosaveStatus";
import { StatusMessage } from "./StatusMessage";
import { useSettingsNavigation } from "./settings-navigation-context";
import styles from "./SettingsPanel.module.css";

function ModelSettings({ report }: { report: SettingsRecovery }): ReactElement {
  const [draft, setDraft] = useSettingsDraft("model/draft", report.settings);
  const { modelRole: roleId, selectModelRole: setRoleId } = useSettingsNavigation();
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [error, setError] = useState("");
  const baselineRef = useSettingsRef("model/baseline", report.settings);
  useEffect(() => {
    const changed = (event: Event): void => {
      const incoming = (event as CustomEvent<ChatSettings>).detail;
      if (!incoming) return;
      const previous = baselineRef.current;
      setDraft((current) => ({
        model: current.model === previous.model ? incoming.model : current.model,
        think: current.think === previous.think ? incoming.think : current.think,
        temperature: current.temperature === previous.temperature ? incoming.temperature : current.temperature,
        numCtx: current.numCtx === previous.numCtx ? incoming.numCtx : current.numCtx,
        solCoding: current.solCoding === previous.solCoding ? incoming.solCoding : current.solCoding,
        grokFallback: current.grokFallback === previous.grokFallback ? incoming.grokFallback : current.grokFallback,
        generateChatImages: current.generateChatImages === previous.generateChatImages ? incoming.generateChatImages : current.generateChatImages,
        keepAlive: current.keepAlive === previous.keepAlive ? incoming.keepAlive : current.keepAlive,
        rolePrompts: incoming.rolePrompts,
        roles: JSON.stringify(current.roles) === JSON.stringify(previous.roles) ? incoming.roles : current.roles,
      }));
      baselineRef.current = incoming;
    };
    window.addEventListener("verbo:settings-changed", changed);
    void window.verbo.settings
      .get()
      .then((next) => changed(new CustomEvent("verbo:settings-changed", { detail: next.settings })))
      .catch(() => setError("Could not refresh model settings."));
    return () => window.removeEventListener("verbo:settings-changed", changed);
  }, [baselineRef, setDraft]);
  const autosave = useSettingsAutosave<Partial<ChatSettings>>(
    "model/save",
    async (patch) => {
      const saved = await window.verbo.settings.patch(patch);
      window.dispatchEvent(new CustomEvent("verbo:settings-changed", { detail: saved }));
    },
    (previous, next) => ({ ...previous, ...next }),
  );
  useEffect(() => {
    void window.verbo.ollama
      .status()
      .then((status) => {
        if (status.ok) setModels(status.models);
        else setError(status.error);
      })
      .catch(() => setError("Could not list installed models."))
      .finally(() => setModelsLoading(false));
  }, []);
  const change = (patch: Partial<ChatSettings>): void => {
    setDraft((current) => ({ ...current, ...patch }));
    autosave.controller.schedule(patch);
  };
  const roles = inferenceRoles(draft);
  const selectedRole = roles[roleId] ?? roles.conversational!;
  const changeRole = (patch: Partial<Pick<InferenceRole, "think" | "temperature" | "numCtx">>): void => {
    change({ roles: { ...roles, [roleId]: { ...selectedRole, ...patch } } });
  };
  const modelData = [...new Set([...models, draft.model])].map((model) => ({
    value: model,
    label: models.length && !models.includes(model) ? `${model} (not installed)` : model,
  }));
  return (
    <SettingsSection
      title="Model behavior"
      description="Choose a shared model, then tune thinking, temperature and context independently for each role."
    >
      {report.issues.map((issue) => (
        <StatusMessage key={issue} display="outline" tone="warning">
          {issue}
        </StatusMessage>
      ))}
      {error ? (
        <StatusMessage display="plain" tone="error">
          {error}
        </StatusMessage>
      ) : null}
      {modelsLoading ? <SettingsLoading label="Loading installed models…" /> : null}
      <ChoiceInput
        label={<SettingsLabel label="Model" tip="Choose an installed Ollama model for your conversations." />}
        data={modelData}
        allowDeselect={false}
        searchable
        nothingFoundMessage="No matching models"
        value={draft.model}
        onChange={(model) => {
          if (model) change({ model });
        }}
      />
      <Switch
        label={`Use ${CODING_MODEL.family} for coding`}
        description={`After local routing, send only the current standalone coding message to ${CODING_MODEL.id} with ${CODING_MODEL.effort} reasoning effort. Uses your ${CODING_MODEL.subscription} login through Codex. Excludes chat history, attachments and local files.`}
        checked={draft.solCoding === true}
        onChange={(event) => change({ solCoding: event.currentTarget.checked })}
      />
      <Switch
        label={`Use ${FALLBACK_MODEL.family} as a fallback`}
        description={`If the local model fails, asks for help or cannot correct a mistake, send the current role’s text to ${FALLBACK_MODEL.id}. This can include conversation history, private notes, code and tool results. Uses your ${FALLBACK_MODEL.subscription} subscription with paid overages disabled. Up to ${FALLBACK_MODEL.maxCalls} attempts per turn.`}
        checked={draft.grokFallback === true}
        onChange={(event) => change({ grokFallback: event.currentTarget.checked })}
      />
      <Switch
        label="Automatically generate chat images"
        description="Use Alo to create a sidebar image after the first reply. You can always click a placeholder to generate an image or right-click an image to regenerate it."
        checked={draft.generateChatImages !== false}
        onChange={(event) => change({ generateChatImages: event.currentTarget.checked })}
      />
      <Tabs value={roleId} onChange={(value) => value && setRoleId(value)} variant="pills">
        <Tabs.List aria-label="Model roles">
          {Object.entries(roles).map(([id, role]) => (
            <Tabs.Tab key={id} value={id}>
              {role.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>
      <SimpleGrid type="container" cols={{ base: 1, "640px": 2 }} spacing="md" className={styles.formFields}>
        <ChoiceInput
          label={
            <SettingsLabel label="Context window" tip="How much conversation the model can use at once. Larger windows use more memory." />
          }
          data={contextChoices(selectedRole.numCtx)}
          allowDeselect={false}
          value={String(selectedRole.numCtx)}
          onChange={(value) => {
            if (value) changeRole({ numCtx: Number(value) });
          }}
        />
        <Switch
          label={<SettingsLabel label="Thinking mode" tip="Let supported models reason before answering." />}
          checked={selectedRole.think}
          onChange={(event) => changeRole({ think: event.currentTarget.checked })}
        />
        <SettingsSlider
          label="Temperature"
          description="Lower values give more consistent answers. Higher values add variety."
          display={selectedRole.temperature.toFixed(1)}
          min={0}
          max={2}
          step={0.1}
          value={selectedRole.temperature}
          onChange={(temperature) => changeRole({ temperature })}
        />
      </SimpleGrid>
      <AutosaveStatus state={autosave.state} retry={() => autosave.controller.retry()} />
    </SettingsSection>
  );
}

function ExportSettings(): ReactElement {
  const enabled = useAdvancedExport();
  const [draft, setDraft] = useSettingsDraft("export/enabled", enabled);
  const autosave = useSettingsAutosave<boolean>("export/save", async (value) => writeAdvancedExport(value));
  return (
    <SettingsSection
      title="Copy and export"
      description="Choose the format for message copy and export. Chat actions always offer both text and full data."
    >
      <Switch
        label={
          <SettingsLabel
            label="Advanced format"
            tip="Message copy and export include parts, tool calls, results, attachments, and the latest turn's model objects as JSON. This setting applies to message actions only."
          />
        }
        checked={draft}
        onChange={(event) => {
          const next = event.currentTarget.checked;
          setDraft(next);
          autosave.controller.schedule(next);
        }}
      />
    </SettingsSection>
  );
}

export function SettingsPage(): ReactElement {
  const navigation = useSettingsNavigation();
  const session = useSettingsSession();
  const contentTab = useDeferredValue(navigation.tab, null);
  const [report, setReport] = useState<SettingsRecovery | null>(null);
  const [voice, setVoice] = useState<VoiceSettings | null>(null);
  const [modelError, setModelError] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const pendingVoice = useRef<Partial<VoiceSettings>>({});
  const voiceAutosave = useSettingsAutosave<Partial<VoiceSettings>>(
    "voice/save",
    async (value) => {
      const saved = await window.verbo.voice.setSettings(value);
      for (const key of Object.keys(value) as (keyof VoiceSettings)[])
        if (pendingVoice.current[key] === value[key]) delete pendingVoice.current[key];
      window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_EVENT, { detail: saved }));
    },
    (previous, next) => ({ ...previous, ...next }),
  );
  useEffect(() => {
    const receive = (event: Event): void => {
      const saved = (event as CustomEvent<VoiceSettings>).detail;
      if (saved) setVoice({ ...saved, ...pendingVoice.current });
    };
    window.addEventListener(VOICE_SETTINGS_EVENT, receive);
    return () => window.removeEventListener(VOICE_SETTINGS_EVENT, receive);
  }, []);
  useEffect(() => {
    if (!navigation.opened || navigation.tab !== "model" || report) return;
    let cancelled = false;
    void window.verbo.settings
      .get()
      .then((settings) => {
        if (!cancelled) setReport(settings);
      })
      .catch(() => {
        if (!cancelled) setModelError("Could not load model settings.");
      });
    return () => {
      cancelled = true;
    };
  }, [navigation.opened, navigation.tab, report, attempt]);
  useEffect(() => {
    if (!navigation.opened || !["listening", "speech"].includes(navigation.tab) || voice) return;
    let cancelled = false;
    void window.verbo.voice
      .settings()
      .then((settings) => {
        if (!cancelled) setVoice(settings);
      })
      .catch(() => {
        if (!cancelled) setVoiceError("Could not load voice settings.");
      });
    return () => {
      cancelled = true;
    };
  }, [navigation.opened, navigation.tab, voice, attempt]);
  const changeVoice = (value: VoiceSettings): void => {
    const patch = Object.fromEntries(
      Object.entries(value).filter(([key, next]) => voice?.[key as keyof VoiceSettings] !== next),
    ) as Partial<VoiceSettings>;
    Object.assign(pendingVoice.current, patch);
    setVoice(value);
    voiceAutosave.controller.schedule(patch);
  };
  return (
    <section
      aria-label="Settings workspace"
      className={styles.workspace}
      hidden={!navigation.opened}
      onBlurCapture={() => {
        window.setTimeout(() => void session.flush(), 0);
      }}
    >
      <Group justify="space-between" className={styles.workspaceHeader}>
        <Group gap="sm">
          <ActionIcon variant="subtle" aria-label="Back to chat" onClick={navigation.showChat}>
            <ArrowLeftIcon size={18} />
          </ActionIcon>
          <Text component="h2" size="xl" fw={500} m={0}>
            Settings
          </Text>
        </Group>
        <Text size="xs" c="dimmed">
          Changes save on blur or after 5 seconds
        </Text>
      </Group>
      {navigation.opened ? (
        <Tabs
          value={navigation.tab}
          onChange={(tab) => navigation.selectTab(tab ?? "model")}
          variant="pills"
          keepMounted={false}
          className={styles.tabs}
          classNames={{ list: styles.tabList, tab: styles.tab }}
        >
          <Tabs.List>
            <Tabs.Tab value="model" leftSection={<BrainCircuitIcon aria-hidden size={16} />}>
              Model
            </Tabs.Tab>
            <Tabs.Tab value="prompts" leftSection={<BookmarkIcon aria-hidden size={16} />}>
              Role prompts
            </Tabs.Tab>
            <Tabs.Tab value="listening" leftSection={<MicIcon aria-hidden size={16} />}>
              Listening
            </Tabs.Tab>
            <Tabs.Tab value="speech" leftSection={<Volume2Icon aria-hidden size={16} />}>
              Speech
            </Tabs.Tab>
            <Tabs.Tab value="actions" leftSection={<TerminalIcon aria-hidden size={16} />}>
              Commands
            </Tabs.Tab>
            <Tabs.Tab value="web" leftSection={<GlobeIcon aria-hidden size={16} />}>
              Web
            </Tabs.Tab>
            <Tabs.Tab value="updates" leftSection={<DownloadIcon aria-hidden size={16} />}>
              Updates
            </Tabs.Tab>
          </Tabs.List>
          {contentTab !== navigation.tab ? <SettingsLoading label="Loading settings…" /> : null}
          {contentTab === "model" ? (
            <Tabs.Panel value="model" className={styles.panel}>
              <Stack gap="xl" className={styles.boundedContent}>
                {report ? (
                  <ModelSettings report={report} />
                ) : (
                  <SettingsLoading
                    label="Loading model settings…"
                    error={modelError}
                    retry={() => {
                      setModelError("");
                      setAttempt((value) => value + 1);
                    }}
                  />
                )}
                <ExportSettings />
                <DiagnosticSettings />
              </Stack>
            </Tabs.Panel>
          ) : null}
          {contentTab === "prompts" ? (
            <Tabs.Panel value="prompts" className={styles.panel}>
              <RolePromptSettings />
            </Tabs.Panel>
          ) : null}
          {contentTab === "listening" ? (
            <Tabs.Panel value="listening" className={styles.panel}>
              {voice ? (
                <Stack className={styles.boundedContent}>
                  <ListeningSettings value={voice} onChange={changeVoice} />
                  <AutosaveStatus state={voiceAutosave.state} retry={() => voiceAutosave.controller.retry()} />
                </Stack>
              ) : (
                <SettingsLoading
                  label="Loading voice settings…"
                  error={voiceError}
                  retry={() => {
                    setVoiceError("");
                    setAttempt((value) => value + 1);
                  }}
                />
              )}
            </Tabs.Panel>
          ) : null}
          {contentTab === "speech" ? (
            <Tabs.Panel value="speech" className={styles.panel}>
              {voice ? (
                <Stack className={styles.boundedContent}>
                  <SpeechSettings value={voice} onChange={changeVoice} />
                  <AutosaveStatus state={voiceAutosave.state} retry={() => voiceAutosave.controller.retry()} />
                </Stack>
              ) : (
                <SettingsLoading
                  label="Loading voice settings…"
                  error={voiceError}
                  retry={() => {
                    setVoiceError("");
                    setAttempt((value) => value + 1);
                  }}
                />
              )}
            </Tabs.Panel>
          ) : null}
          {contentTab === "actions" ? (
            <Tabs.Panel value="actions" className={`${styles.panel} ${styles.commandsPanel}`}>
              <ActionsSettings files={<FileSettings />} />
            </Tabs.Panel>
          ) : null}
          {contentTab === "web" ? (
            <Tabs.Panel value="web" className={styles.panel}>
              <div className={styles.boundedContent}>
                <WebSettings />
              </div>
            </Tabs.Panel>
          ) : null}
          {contentTab === "updates" ? (
            <Tabs.Panel value="updates" className={styles.panel}>
              <div className={styles.boundedContent}>
                <UpdateSettings />
              </div>
            </Tabs.Panel>
          ) : null}
        </Tabs>
      ) : null}
    </section>
  );
}

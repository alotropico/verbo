import type { ReactElement } from "react";
import { useSettingsNavigation } from "./settings-navigation-context";
import { MemorySettings } from "./MemorySettings";
import { Stack, Tabs, Text, Textarea } from "@mantine/core";
import { DEFAULT_ROLE_PROMPTS, ROLE_PROMPT_GROUPS, type RolePrompts } from "@shared/role-prompts";
import { useSettingsAutosave, useSettingsDraft } from "@/hooks/use-settings-draft";
import { useSettingsResource } from "@/hooks/use-settings-resource";
import { AutosaveStatus } from "./AutosaveStatus";
import { SettingsLoading } from "./SettingsLoading";
import { SettingsSection } from "./SettingsSection";

export function RolePromptSettings(): ReactElement {
  const resource = useSettingsResource("role-prompts/settings", () => window.verbo.settings.get());
  return resource.data ? (
    <PromptEditor initial={resource.data.settings.rolePrompts ?? {}} />
  ) : (
    <SettingsLoading label="Loading role prompts…" error={resource.error} retry={() => void resource.reload()} />
  );
}

function PromptEditor({ initial }: { initial: RolePrompts }): ReactElement {
  const { promptRole: role, selectPromptRole: setRole } = useSettingsNavigation();
  const [draft, setDraft] = useSettingsDraft("role-prompts/draft", initial);
  const autosave = useSettingsAutosave<RolePrompts>("role-prompts/save", async (rolePrompts) => {
    const saved = await window.verbo.settings.patch({ rolePrompts });
    window.dispatchEvent(new CustomEvent("verbo:settings-changed", { detail: saved }));
    window.dispatchEvent(new Event("verbo:memory-changed"));
  });
  const group = ROLE_PROMPT_GROUPS.find((item) => item.id === role);
  return (
    <SettingsSection
      title="Role prompts"
      description="Edit the guidance each role uses. Every role stays active as needed; selecting a tab only chooses which guidance to edit. Workflows can add guidance or replace it for a specific task."
    >
      <Tabs value={role} onChange={(value) => value && setRole(value)} variant="pills">
        <Tabs.List aria-label="Prompt roles">
          <Tabs.Tab value="all-notes">All context notes</Tabs.Tab>
          {ROLE_PROMPT_GROUPS.map((item) => (
            <Tabs.Tab key={item.id} value={item.id}>
              {item.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>
      <Stack gap="lg">
        {(group?.prompts ?? []).map(({ id, label }) => (
          <Textarea
            key={id}
            label={label}
            autosize
            minRows={4}
            maxRows={18}
            maxLength={24000}
            value={draft[id] ?? DEFAULT_ROLE_PROMPTS[id]}
            onChange={(event) => {
              const next = { ...draft, [id]: event.currentTarget.value };
              setDraft(next);
              autosave.controller.schedule(next);
            }}
          />
        ))}
        {group ? (
          <Text size="xs" c="dimmed">
            An empty prompt disables that piece of guidance. On-demand notes are managed in Commands → Memories.
          </Text>
        ) : null}
      </Stack>
      <MemorySettings key={role} inclusion="always" audience={group?.id} />
      <AutosaveStatus state={autosave.state} retry={() => autosave.controller.retry()} />
    </SettingsSection>
  );
}

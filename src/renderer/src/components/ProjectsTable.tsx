import { TagEditor } from "./TagEditor";
import { ProjectProcessSettings } from "./ProjectProcessSettings";
import { ActionIcon, Button, Loader, MultiSelect, Select, Stack, Switch, Table, Textarea, Text, TextInput, Tooltip } from "@mantine/core";
import type { ProjectPreferences, ProjectSettings, RegisteredApplication } from "@shared/application-registration";
import { Trash2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactElement } from "react";
import { useSettingsAutosave, useSettingsDraft, useSettingsForm, useSettingsRef } from "@/hooks/use-settings-draft";
import a11y from "@/lib/a11y.module.css";
import { AutosaveStatus } from "./AutosaveStatus";
import { useConfirmation } from "./confirmation-context";
import { applicationOptions, projectFormValues, validateProjectDraft } from "./project-table-model";
import styles from "./ProjectsTable.module.css";
import { SettingsLabel } from "./SettingsLabel";
import { StatusMessage } from "./StatusMessage";

// Combobox keeps closed dropdowns mounted by default; with many rows that is hundreds of hidden options.
const COMBOBOX_PROPS = { keepMounted: false } as const;

function ProjectRow({
  project,
  applications,
  reload,
}: {
  project: ProjectSettings;
  applications: RegisteredApplication[];
  reload: () => void;
}): ReactElement {
  const confirm = useConfirmation();
  const [describing, setDescribing] = useState(false);
  const key = `project/${project.id}/`;
  const identity = `${project.name} (${project.alias})`;
  const [error, setError] = useSettingsDraft(key + "error", "");
  const [write, setWrite] = useSettingsDraft(key + "write", project.write);
  const baselineRef = useSettingsRef(key + "write-baseline", project.write);
  const writeAutosave = useSettingsAutosave<boolean>(key + "write-save", async (next) => {
    const result = await window.verbo.projects.setWrite({ id: project.id, write: next });
    if (!result.ok) {
      setError(result.summary);
      throw new Error(result.summary);
    }
    baselineRef.current = next;
    reload();
  });
  const synchronizeWrite = useEffectEvent(() => {
    if (writeAutosave.state.status === "saving" || writeAutosave.state.status === "error") return;
    if (write === baselineRef.current) {
      setWrite(project.write);
      baselineRef.current = project.write;
    }
  });
  useEffect(() => {
    synchronizeWrite();
  }, [project.write]);
  const [aliasSearch, setAliasSearch] = useSettingsDraft(key + "alias-search", "");
  const autosave = useSettingsAutosave<ProjectPreferences>(key + "save", async (value) => {
    const result = await window.verbo.commands.saveProject(value);
    if (!result.ok) throw new Error(result.summary);
    reload();
  });
  const form = useSettingsForm(key + "form", {
    mode: "uncontrolled",
    initialValues: projectFormValues(project),
    onValuesChange: (values) => {
      const checked = validateProjectDraft(values);
      setError(checked.ok ? "" : checked.message);
      if (checked.ok) autosave.controller.schedule(checked.data);
    },
  });
  const current = form.getValues();
  const options = applicationOptions(applications, [
    ...new Set(
      [
        project.defaultApplicationId,
        current.defaultApplicationId,
        ...project.favoriteApplicationIds,
        ...current.favoriteApplicationIds,
      ].filter((id): id is string => Boolean(id)),
    ),
  ]);
  const flush = (): void => void autosave.controller.flush();
  const nameProps = form.getInputProps("name");
  const generateDescription = async (): Promise<void> => {
    setDescribing(true);
    setError("");
    try {
      const { description } = await window.verbo.projects.describe(project.id);
      form.setFieldValue("description", description);
      await autosave.controller.flush();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not describe this project.");
    } finally {
      setDescribing(false);
    }
  };
  const aliasProps = form.getInputProps("aliases");
  return (
    <>
      <Table.Tr className={styles.row}>
        <Table.Td className={styles.nameCell}>
          <TextInput
            aria-label={`Display name for ${identity}`}
            key={form.key("name")}
            {...nameProps}
            onBlur={(event) => {
              nameProps.onBlur?.(event);
              flush();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") flush();
            }}
          />
        </Table.Td>
        <Table.Td className={styles.aliasCell}>
          <Stack gap={4}>
            <TagEditor
              fixedValues={[project.alias]}
              aria-label={`Additional aliases for ${identity}`}
              maxTags={12}
              comboboxProps={COMBOBOX_PROPS}
              searchValue={aliasSearch}
              onSearchChange={setAliasSearch}
              placeholder={current.aliases.length ? undefined : "Add alias…"}
              key={form.key("aliases")}
              {...aliasProps}
              onBlur={(event) => {
                aliasProps.onBlur?.(event);
                flush();
              }}
            />
          </Stack>
        </Table.Td>
        <Table.Td className={styles.pathCell}>
          <Text size="xs" className={styles.path} title={project.path}>
            {project.path}
          </Text>
        </Table.Td>
        <Table.Td className={styles.switchCell}>
          <Switch
            aria-label={`Available for opening: ${identity}`}
            key={form.key("enabled")}
            {...form.getInputProps("enabled", { type: "checkbox" })}
          />
        </Table.Td>
        <Table.Td className={styles.switchCell}>
          <Switch
            aria-label={`Write access: ${identity}`}
            checked={write}
            thumbIcon={writeAutosave.state.status === "saving" ? <Loader size={10} /> : undefined}
            onChange={(event) => {
              const next = event.currentTarget.checked;
              setWrite(next);
              setError("");
              writeAutosave.controller.schedule(next);
            }}
            onBlur={() => void writeAutosave.controller.flush()}
          />
        </Table.Td>
        <Table.Td className={styles.selectCell}>
          <Select
            aria-label={`Default application for ${identity}`}
            data={options}
            clearable
            searchable
            allowDeselect
            comboboxProps={COMBOBOX_PROPS}
            placeholder="No default"
            key={form.key("defaultApplicationId")}
            {...form.getInputProps("defaultApplicationId")}
          />
        </Table.Td>
        <Table.Td className={styles.selectCell}>
          <MultiSelect
            aria-label={`Favorite applications for ${identity}`}
            data={options}
            maxValues={16}
            searchable
            comboboxProps={COMBOBOX_PROPS}
            key={form.key("favoriteApplicationIds")}
            {...form.getInputProps("favoriteApplicationIds")}
          />
        </Table.Td>
        <Table.Td className={styles.statusCell}>
          <Stack gap={4}>
            {autosave.state.status === "saving" ? (
              <Text size="xs" c="dimmed" aria-live="polite">
                <Loader size={12} color="currentColor" aria-hidden /> Saving…
              </Text>
            ) : null}
            <AutosaveStatus state={autosave.state} retry={() => autosave.controller.retry()} />
            <AutosaveStatus state={writeAutosave.state} retry={() => writeAutosave.controller.retry()} />
            {error ? (
              <StatusMessage display="plain" size="sm" tone="error">
                {error}
              </StatusMessage>
            ) : null}
          </Stack>
        </Table.Td>
        <Table.Td className={styles.actionCell}>
          <Tooltip label={`Remove ${project.name}`} events={{ hover: true, focus: true, touch: false }}>
            <ActionIcon
              variant="subtle"
              color="red"
              aria-label={`Remove project ${identity}`}
              onClick={() =>
                void confirm({
                  title: "Remove project?",
                  message: "Remove " + project.name + " from registered projects? The folder will remain.",
                  confirmLabel: "Remove project",
                  destructive: true,
                  onConfirm: async () => {
                    await autosave.controller.reset();
                    await writeAutosave.controller.reset();
                    const result = await window.verbo.projects.remove(project.id);
                    if (!result.ok) throw new Error(result.summary);
                    reload();
                  },
                })
              }
            >
              <Trash2Icon aria-hidden size={16} />
            </ActionIcon>
          </Tooltip>
        </Table.Td>
      </Table.Tr>
      <Table.Tr>
        <Table.Td colSpan={9}>
          <Stack gap="xs" className={styles.description}>
            <Textarea
              label={`Description for ${project.name}`}
              aria-label={`Description for ${identity}`}
              placeholder="Project description"
              autosize
              minRows={2}
              maxRows={6}
              key={form.key("description")}
              {...form.getInputProps("description")}
            />
            <Button
              size="xs"
              variant="subtle"
              loading={describing}
              onClick={() => {
                if (form.getValues().description?.trim())
                  void confirm({
                    title: "Replace project description?",
                    message: `Replace the description for ${project.name} with a folder, file and extension summary?`,
                    confirmLabel: "Replace description",
                    onConfirm: generateDescription,
                  });
                else void generateDescription();
              }}
            >
              Generate description
            </Button>
            <ProjectProcessSettings
              projectId={project.id}
              processes={current.developmentProcesses ?? []}
              onChange={(value) => {
                form.setFieldValue("developmentProcesses", value);
                flush();
              }}
            />
          </Stack>
        </Table.Td>
      </Table.Tr>
    </>
  );
}

export function ProjectsTable({
  projects,
  applications,
  reload,
}: {
  projects: ProjectSettings[];
  applications: RegisteredApplication[];
  reload: () => void;
}): ReactElement {
  return (
    <Table.ScrollContainer
      className={styles.tableContainer}
      minWidth={1120}
      scrollAreaProps={{
        type: "auto",
        scrollbars: "x",
        classNames: { viewport: styles.tableViewport },
      }}
    >
      <Table
        aria-label="Registered projects"
        verticalSpacing="sm"
        horizontalSpacing="sm"
        borderColor="var(--sidebar-border)"
        classNames={{ th: styles.columnHeading }}
      >
        <Table.Thead>
          <Table.Tr>
            <Table.Th>
              <SettingsLabel label="Name" tip="A readable name for this project folder." />
            </Table.Th>
            <Table.Th>
              <SettingsLabel
                label="Aliases"
                tip="Other lowercase project names. Press Enter or comma to add one. The original alias is retained."
              />
            </Table.Th>
            <Table.Th>Path</Table.Th>
            <Table.Th>
              <SettingsLabel label="Available" tip="Allow Verbo to open this project with a trusted application." />
            </Table.Th>
            <Table.Th>
              <SettingsLabel
                label="Write access"
                tip="Allow file changes inside this project. This project setting takes precedence over a broader folder setting."
              />
            </Table.Th>
            <Table.Th>
              <SettingsLabel
                label="Default application"
                tip="Open with this application unless you request another. Clear it to use no default."
              />
            </Table.Th>
            <Table.Th>
              <SettingsLabel label="Favorite applications" tip="Up to 16 applications to offer for this project." />
            </Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th>
              <span className={a11y.srOnly}>Actions</span>
            </Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {projects.map((project) => (
            <ProjectRow key={project.id} project={project} applications={applications} reload={reload} />
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

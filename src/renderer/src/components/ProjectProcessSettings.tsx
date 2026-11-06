import { Button, Group, Modal, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { useState, type ReactElement } from "react";
import { useSettingsForm } from "@/hooks/use-settings-draft";
import { configuredProcessSchema } from "@shared/project-process";
import type { ProjectPreferences } from "@shared/application-registration";

type Processes = NonNullable<ProjectPreferences["developmentProcesses"]>;

export function ProjectProcessSettings({
  projectId,
  processes,
  onChange,
}: {
  projectId: string;
  processes: Processes;
  onChange: (value: Processes) => void;
}): ReactElement {
  const [opened, setOpened] = useState(false);
  const form = useSettingsForm(`project/${projectId}/process-form`, {
    mode: "uncontrolled",
    initialValues: { name: "dev", executable: "", entrypoint: "", arguments: "" },
  });
  const save = form.onSubmit((values) => {
    const parsed = configuredProcessSchema.safeParse({
      name: values.name,
      executable: values.executable,
      argv: [values.entrypoint, ...values.arguments.split(/\r?\n/u).filter(Boolean)],
    });
    if (!parsed.success) {
      form.setFieldError("name", parsed.error.issues[0]?.message ?? "Check the process settings.");
      return;
    }
    const next = [...processes.filter((item) => item.name !== parsed.data.name), parsed.data];
    if (next.length > 16) {
      form.setFieldError("name", "At most 16 processes can be configured per project.");
      return;
    }
    onChange(next);
    setOpened(false);
  });
  return (
    <>
      <Button size="xs" variant="subtle" onClick={() => setOpened(true)}>
        Development processes{processes.length ? ` (${processes.length})` : ""}
      </Button>
      <Modal opened={opened} onClose={() => setOpened(false)} title="Development processes">
        <Stack gap="sm">
          <Text size="sm">
            Choose a direct Node entrypoint for this project. Verbo asks before starting it and stops its owned process tree when Verbo
            closes.
          </Text>
          {processes.map((process) => (
            <Group key={process.name} justify="space-between">
              <Button
                variant="subtle"
                size="xs"
                onClick={() =>
                  form.setValues({
                    name: process.name,
                    executable: process.executable,
                    entrypoint: process.argv[0]!,
                    arguments: process.argv.slice(1).join("\n"),
                  })
                }
              >
                {process.name}
              </Button>
              <Button variant="subtle" size="xs" onClick={() => onChange(processes.filter((item) => item.name !== process.name))}>
                Remove configuration
              </Button>
            </Group>
          ))}
          <form onSubmit={save}>
            <Stack gap="sm">
              <TextInput
                label="Script name"
                description="Use this name when asking Verbo to start the process."
                key={form.key("name")}
                {...form.getInputProps("name")}
              />
              <TextInput
                label="Node executable"
                placeholder="C:\\Program Files\\nodejs\\node.exe"
                key={form.key("executable")}
                {...form.getInputProps("executable")}
              />
              <TextInput
                label="Project entrypoint"
                description="JavaScript file relative to this project; shell commands are not accepted."
                placeholder="node_modules/vite/bin/vite.js"
                key={form.key("entrypoint")}
                {...form.getInputProps("entrypoint")}
              />
              <Textarea
                label="Arguments"
                description="One argument per line. Optional."
                key={form.key("arguments")}
                {...form.getInputProps("arguments")}
              />
              <Button type="submit">Save configuration</Button>
            </Stack>
          </form>
        </Stack>
      </Modal>
    </>
  );
}

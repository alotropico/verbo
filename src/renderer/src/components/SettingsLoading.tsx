import { Button, Stack } from "@mantine/core";
import type { ReactElement } from "react";
import { StatusMessage } from "./StatusMessage";

export function SettingsLoading({ label, error = "", retry }: { label: string; error?: string; retry?: () => void }): ReactElement {
  return error ? (
    <Stack gap="xs">
      <StatusMessage display="outline" tone="error">
        {error}
      </StatusMessage>
      {retry ? (
        <Button variant="default" size="xs" onClick={retry}>
          Try again
        </Button>
      ) : null}
    </Stack>
  ) : (
    <StatusMessage display="loading" tone="info">
      {label}
    </StatusMessage>
  );
}

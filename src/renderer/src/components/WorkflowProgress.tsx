import type { ReactElement } from "react";
import { Button, Text } from "@mantine/core";
import { stageEventSchema } from "@shared/workflows";
import { routingStageSchema } from "@shared/workflows";
import {
  CollapsibleRoot,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./assistant-ui/elements/collapsible-root";

export function WorkflowRoutingNotice({
  data,
}: {
  data: unknown;
}): ReactElement | null {
  const parsed = routingStageSchema.safeParse(data);
  if (!parsed.success) return null;
  const stage = parsed.data;
  return (
    <Text size="xs" c="dimmed">
      Decision · {stage.state}
      {stage.workflowId
        ? ` · ${stage.workflowId}`
        : stage.disposition
          ? ` · ${stage.disposition}`
          : ""}
    </Text>
  );
}

export function WorkflowStageNotice({
  data,
}: {
  data: unknown;
}): ReactElement | null {
  const parsed = stageEventSchema.safeParse(data);
  if (!parsed.success) return null;
  const stage = parsed.data;
  const attribution = stage.attribution;
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger render={<Button variant="subtle" size="xs" />}>
        {stage.label} · {stage.state}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Text size="xs">
          {attribution.workflowId} v{attribution.definitionVersion} ·{" "}
          {attribution.agentId ?? "branch"} ·{" "}
          {attribution.modelProfileId ?? "deterministic"}
        </Text>
        <Text size="xs">Execution: {attribution.executionId}</Text>
        <Text size="xs">Step run: {attribution.stepRunId}</Text>
        {stage.summary ? <Text size="sm">{stage.summary}</Text> : null}
      </CollapsibleContent>
    </CollapsibleRoot>
  );
}

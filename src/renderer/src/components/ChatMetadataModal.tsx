import { Button, Group, Modal, Stack, Table, Text } from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import type { ChatMetadata } from "@shared/token-usage";
import { PendingIndicator } from "./assistant-ui/elements/pending-indicator";
import styles from "./ChatMetadataModal.module.css";

const format = (value: number, estimated: boolean): string => (estimated ? "≈ " : "") + value.toLocaleString();

function UsageDetails({ data }: { data: ChatMetadata }): ReactElement {
  const { models, messages, replies, trackedReplies } = data;
  const input = models.reduce((sum, row) => sum + row.input, 0);
  const output = models.reduce((sum, row) => sum + row.output, 0);
  const calls = models.reduce((sum, row) => sum + row.calls, 0);
  const titles = models.reduce((sum, row) => sum + row.titleCalls, 0);
  const estimated = models.some((row) => row.estimatedInput || row.estimatedOutput);
  return (
    <Stack gap="md" className={styles.details}>
      <div>
        <Text fw={600} className={styles.name}>
          {data.title}
        </Text>
        <Text size="xs" c="dimmed" mt={4}>
          Started {new Date(data.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
          {" · "}
          {messages.toLocaleString()} {messages === 1 ? "message" : "messages"}
        </Text>
      </div>
      {calls ? (
        <>
          <Group justify="space-between" align="end" gap="xs" className={styles.total}>
            <div>
              <Text size="xs" c="dimmed">
                Total tokens
              </Text>
              <Text size="xl" fw={600}>
                {format(
                  input + output,
                  models.some((row) => row.estimatedTotal),
                )}
              </Text>
            </div>
            <Text size="sm">
              {calls.toLocaleString()} model {calls === 1 ? "call" : "calls"}
            </Text>
          </Group>
          <div className={styles.scroll}>
            <Table aria-label="Token usage by model" className={styles.table} verticalSpacing="xs" horizontalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Model</Table.Th>
                  <Table.Th>Calls</Table.Th>
                  <Table.Th>Input</Table.Th>
                  <Table.Th>Output</Table.Th>
                  <Table.Th>Total</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {models.map((row) => (
                  <Table.Tr key={JSON.stringify([row.remoteFamily, row.model])}>
                    <Table.Td>
                      <Text size="sm" fw={500}>
                        {row.remoteFamily || "Local"}
                      </Text>
                      <Text size="xs" c="dimmed" className={styles.name}>
                        {row.model}
                      </Text>
                    </Table.Td>
                    <Table.Td>{row.calls.toLocaleString()}</Table.Td>
                    <Table.Td>{format(row.input, row.estimatedInput)}</Table.Td>
                    <Table.Td>{format(row.output, row.estimatedOutput)}</Table.Td>
                    <Table.Td>{format(row.input + row.output, row.estimatedTotal)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
              {models.length > 1 && (
                <Table.Tfoot>
                  <Table.Tr>
                    <Table.Th>All models</Table.Th>
                    <Table.Th>{calls.toLocaleString()}</Table.Th>
                    <Table.Th>
                      {format(
                        input,
                        models.some((row) => row.estimatedInput),
                      )}
                    </Table.Th>
                    <Table.Th>
                      {format(
                        output,
                        models.some((row) => row.estimatedOutput),
                      )}
                    </Table.Th>
                    <Table.Th>
                      {format(
                        input + output,
                        models.some((row) => row.estimatedTotal),
                      )}
                    </Table.Th>
                  </Table.Tr>
                </Table.Tfoot>
              )}
            </Table>
          </div>
          <Stack gap={4}>
            <Text size="xs" c="dimmed">
              Usage recorded for {trackedReplies} of {replies} saved {replies === 1 ? "reply" : "replies"}.
              {titles > 0 && " Includes " + titles + (titles === 1 ? " title generation." : " title generations.")}
              {trackedReplies < replies && " Older replies or local commands may have no counts."}
            </Text>
            <Text size="xs" c="dimmed">
              {estimated ? "≈ includes estimates where the model did not report a count." : "Counts reported by the models."} Each call
              includes its own input, including repeated context.
            </Text>
          </Stack>
        </>
      ) : (
        <Text size="sm" c="dimmed" role="status">
          No token usage is available for this chat.
        </Text>
      )}
    </Stack>
  );
}

export function ChatMetadataModal({ id, onClose }: { id: string; onClose: () => void }): ReactElement {
  const [data, setData] = useState<ChatMetadata | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    if (typeof window.verbo.storage.metadata !== "function") return;
    void window.verbo.storage.metadata(id).then(
      (value) => {
        if (active) setData(value);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [id, revision]);
  return (
    <Modal opened onClose={onClose} centered size="lg" title="Chat metadata">
      {typeof window.verbo.storage.metadata !== "function" ? (
        <Text size="sm">Restart Verbo to load chat metadata.</Text>
      ) : failed ? (
        <Group>
          <Text role="alert" size="sm">
            Could not load chat metadata.
          </Text>
          <Button
            size="xs"
            variant="light"
            onClick={() => {
              setFailed(false);
              setRevision((n) => n + 1);
            }}
          >
            Try again
          </Button>
        </Group>
      ) : data ? (
        <UsageDetails data={data} />
      ) : (
        <Group justify="center" py="xl">
          <PendingIndicator label="Loading chat metadata" />
        </Group>
      )}
    </Modal>
  );
}

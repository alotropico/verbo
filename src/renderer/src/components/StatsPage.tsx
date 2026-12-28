import { useAuiState } from "@assistant-ui/react";
import { ActionIcon, Button, Group, SegmentedControl, Table, Tabs, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { ArrowUpRightIcon, ChartColumnIcon, GaugeIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { GOAL_MS, LATENCY_LIMITS, STATS_RANGES, type ChatStats, type StatsRange } from "@shared/chat-stats";
import { chatPlaceholderTitle } from "@shared/thread-title";
import { PendingIndicator } from "./assistant-ui/elements/pending-indicator";
import { useSettingsNavigation } from "./settings-navigation-context";
import styles from "./StatsPage.module.css";

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const instant = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const goal = GOAL_MS / 1000;
const count = (value: number): string => value.toLocaleString();
function percent(n: number, total: number): string {
  if (!total) return "—";
  const value = (100 * n) / total;
  if (n > 0 && value < 0.1) return "<0.1%";
  if (n < total && value > 99.9) return ">99.9%";
  return number.format(value) + "%";
}

function duration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return count(Math.round(ms)) + " ms";
  // Avoid rounding a result just below the target up to the target itself.
  if (ms < GOAL_MS && ms >= GOAL_MS - 50) return "<" + goal + " s";
  if (ms < 60000) return number.format(ms / 1000) + " s";
  return Math.floor(ms / 60000) + "m " + Math.floor((ms % 60000) / 1000) + "s";
}

function Metrics({ rows }: { rows: [string, string, string][] }): ReactElement {
  return (
    <div className={styles.metrics}>
      {rows.map(([label, value, note]) => (
        <div key={label} className={styles.panel}>
          <Text size="sm" c="dimmed">
            {label}
          </Text>
          <Text size="xl" fw={600} my={4}>
            {value}
          </Text>
          <Text size="xs" c="dimmed">
            {note}
          </Text>
        </div>
      ))}
    </div>
  );
}

function Bars({ rows, total }: { rows: [string, number, string][]; total: number }): ReactElement {
  return (
    <div className={styles.bars}>
      {rows.map(([label, n, color]) => (
        <div className={styles.barRow} key={label}>
          <Text size="sm">{label}</Text>
          <div className={styles.track} aria-hidden>
            <div style={{ background: color, width: (total ? (100 * n) / total : 0) + "%" }} />
          </div>
          <Text size="sm" ta="right">
            {count(n)}
          </Text>
          <Text size="xs" ta="right" c="dimmed">
            {percent(n, total)}
          </Text>
        </div>
      ))}
    </div>
  );
}

function Overview({ stats }: { stats: ChatStats }): ReactElement {
  const { replies, chats, daily, outcomes, timing, fallbacks } = stats;
  const peak = Math.max(...daily.map((day) => day.replies));
  const active = daily.filter((day) => day.replies).length;
  return (
    <>
      <Metrics
        rows={[
          ["Chats", count(chats), "With saved replies"],
          ["Replies", count(replies), count(active) + (active === 1 ? " active day" : " active days")],
          ["Under " + goal + " seconds", percent(timing.underGoal, timing.samples), count(timing.samples) + " timed replies"],
          ["Recorded fallback", percent(fallbacks, replies), count(fallbacks) + (fallbacks === 1 ? " reply" : " replies")],
        ]}
      />
      <section className={styles.panel}>
        <Group justify="space-between" gap="xs">
          <Text component="h2" size="sm" fw={600}>
            Replies per day
          </Text>
          <Text size="xs" c="dimmed">
            Peak of {count(peak)}
          </Text>
        </Group>
        <div className={styles.daily} role="img" aria-label={daily.map((day) => date.format(day.date) + " " + day.replies).join(", ")}>
          {daily.map((day) => (
            <Tooltip
              key={day.date}
              label={date.format(day.date) + " · " + count(day.replies) + (day.replies === 1 ? " reply" : " replies")}
            >
              <div className={styles.day}>{day.replies > 0 && <div style={{ height: (100 * day.replies) / peak + "%" }} />}</div>
            </Tooltip>
          ))}
        </div>
        <Group justify="space-between" mt="xs">
          <Text size="xs" c="dimmed">
            {date.format(daily[0].date)}
          </Text>
          <Text size="xs" c="dimmed">
            {date.format(daily[daily.length - 1].date)}
          </Text>
        </Group>
      </section>
      <section className={styles.panel}>
        <Text component="h2" size="sm" fw={600}>
          Reply status
        </Text>
        <Bars
          total={replies}
          rows={[
            ["No issues reported", outcomes.success, "var(--success)"],
            ["Warning", outcomes.warning, "var(--insight)"],
            ["Error", outcomes.error, "var(--destructive)"],
            ["Stopped", outcomes.stopped, "var(--muted-foreground)"],
          ]}
        />
      </section>
      <Text size="xs" c="dimmed">
        Includes archived chats. Fallback counts each reply with a recorded fallback once. Direct remote requests are excluded from that
        count.
      </Text>
    </>
  );
}

function SlowReplies({ replies }: { replies: ChatStats["slowest"] }): ReactElement {
  const items = useAuiState((s) => s.threads.threadItems);
  const { openSavedChat } = useSettingsNavigation();
  return (
    <section className={styles.panel}>
      <Text component="h2" size="sm" fw={600}>
        Slowest replies at or above {goal} seconds
      </Text>
      {replies.map(({ at, ms, threadId }, index) => {
        const item = items.find((entry) => entry.remoteId === threadId || entry.id === threadId);
        const title = item?.title || chatPlaceholderTitle(threadId);
        return (
          <UnstyledButton key={index} className={styles.link} disabled={!item} onClick={() => item && openSavedChat(item.id)}>
            <div className={styles.name}>
              <Text truncate size="sm">
                {title}
              </Text>
              <Text size="xs" c="dimmed">
                {instant.format(at)}
                {item?.status === "archived" && " · Archived"}
              </Text>
            </div>
            <Text size="sm" fw={500}>
              {duration(ms)}
            </Text>
            <ArrowUpRightIcon size={15} aria-hidden />
          </UnstyledButton>
        );
      })}
    </section>
  );
}

function Performance({ stats }: { stats: ChatStats }): ReactElement {
  const { timing, replies, distribution, stages, slowest } = stats;
  const { samples, underGoal } = timing;
  const limits = LATENCY_LIMITS.map((ms) => ms / 1000);
  return (
    <>
      <Metrics
        rows={[
          ["Under " + goal + " seconds", percent(underGoal, samples), count(underGoal) + " of " + count(samples) + " timed"],
          ["Median", duration(timing.median), "50th percentile"],
          ["95th percentile", duration(timing.p95), "Upper end of reply times"],
          ["Timing coverage", percent(samples, replies), count(samples) + " of " + count(replies) + " replies"],
        ]}
      />
      <Text size="xs" c="dimmed">
        Work time runs from the start of processing until the result is ready. Approval waits, stopped replies, errors and missing timings
        are excluded.
      </Text>
      {samples ? (
        <section className={styles.panel}>
          <Text component="h2" size="sm" fw={600}>
            Reply times
          </Text>
          <Bars
            total={samples}
            rows={distribution.map((n, i) => {
              const label =
                i === 0
                  ? "Under " + limits[0] + " s"
                  : i === limits.length
                    ? limits[i - 1] + " s and over"
                    : limits[i - 1] + " to <" + limits[i] + " s";
              return [label, n, limits[i] <= goal ? "var(--success)" : "var(--muted-foreground)"];
            })}
          />
        </section>
      ) : (
        <Text size="sm" c="dimmed">
          No eligible reply timings in this period.
        </Text>
      )}
      {stages.length > 0 && (
        <section className={styles.panel}>
          <Text component="h2" size="sm" fw={600}>
            Processing stages
          </Text>
          <Table mt="xs" className={styles.table}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Stage</Table.Th>
                <Table.Th>Samples</Table.Th>
                <Table.Th>Median</Table.Th>
                <Table.Th>P95</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {stages.map(({ label, timing: stage }) => (
                <Table.Tr key={label}>
                  <Table.Td>{label}</Table.Td>
                  <Table.Td>{count(stage.samples)}</Table.Td>
                  <Table.Td>{duration(stage.median)}</Table.Td>
                  <Table.Td>{duration(stage.p95)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Text size="xs" c="dimmed" mt="sm">
            Each recorded stage counts separately. Stages can overlap or repeat within a reply.
          </Text>
        </section>
      )}
      {slowest.length > 0 && <SlowReplies replies={slowest} />}
    </>
  );
}

function StatsReport({ days, refresh }: { days: StatsRange; refresh: () => void }): ReactElement {
  const { statsTab } = useSettingsNavigation();
  const [stats, setStats] = useState<ChatStats | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void window.verbo.storage.stats(days).then(
      (report) => {
        if (active) setStats(report);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [days]);
  if (failed)
    return (
      <Group className={styles.notice}>
        <Text role="alert" size="sm">
          Could not load chat statistics.
        </Text>
        <Button variant="light" size="xs" onClick={refresh}>
          Try again
        </Button>
      </Group>
    );
  if (!stats)
    return (
      <div className={styles.notice}>
        <PendingIndicator label="Loading statistics" />
      </div>
    );
  if (!stats.replies)
    return (
      <Text role="status" size="sm" c="dimmed" className={styles.notice}>
        No saved replies in this period.
      </Text>
    );
  return (
    <Tabs.Panel className={styles.report} value={statsTab ?? "overview"} key={statsTab}>
      {statsTab === "overview" ? <Overview stats={stats} /> : <Performance stats={stats} />}
    </Tabs.Panel>
  );
}

export function StatsPage(): ReactElement | null {
  const { statsTab, openStats } = useSettingsNavigation();
  const [days, setDays] = useState<StatsRange>(7);
  const [revision, setRevision] = useState(0);
  const refresh = (): void => setRevision((n) => n + 1);
  if (!statsTab) return null;
  if (typeof window.verbo.storage.stats !== "function") {
    return (
      <Text role="status" size="sm" className={styles.notice}>
        Restart Verbo to load the new Stats service.
      </Text>
    );
  }
  return (
    <section className={styles.page} aria-label="Stats">
      <Tabs
        className={styles.tabs}
        variant="pills"
        value={statsTab}
        onChange={(value) => openStats(value === "performance" ? value : "overview")}
      >
        <Group justify="space-between" gap="xs">
          <Tabs.List aria-label="Stats tabs">
            <Tabs.Tab value="overview" leftSection={<ChartColumnIcon size={16} aria-hidden />}>
              Overview
            </Tabs.Tab>
            <Tabs.Tab value="performance" leftSection={<GaugeIcon size={16} aria-hidden />}>
              Performance
            </Tabs.Tab>
          </Tabs.List>
          <Group gap="xs" wrap="nowrap">
            <SegmentedControl
              size="xs"
              aria-label="Stats period"
              data={STATS_RANGES.map((value) => ({ value: String(value), label: value + " days" }))}
              value={String(days)}
              onChange={(value) => setDays(STATS_RANGES.find((n) => String(n) === value) ?? 7)}
            />
            <Tooltip label="Refresh stats">
              <ActionIcon variant="subtle" aria-label="Refresh stats" onClick={refresh}>
                <RefreshCwIcon size={15} />
              </ActionIcon>
            </Tooltip>
          </Group>
        </Group>
        <StatsReport key={days + "-" + revision} days={days} refresh={refresh} />
      </Tabs>
    </section>
  );
}

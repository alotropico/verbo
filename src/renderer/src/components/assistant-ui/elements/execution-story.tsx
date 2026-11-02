import { SegmentedControl, Tooltip, UnstyledButton } from "@mantine/core";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CommandIcon,
  FileTextIcon,
  ListIcon,
  PenLineIcon,
  SearchIcon,
  TerminalIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactElement,
} from "react";
import {
  projectExecutionStory,
  type StoryActionIcon,
  type StoryActor,
  type StoryRow,
  type StorySegment,
  type StoryStatusSymbol,
} from "@shared/execution-story";
import type { ExecutionTrace } from "@shared/execution-trace";
import { cx } from "@/lib/cx";
import {
  STORY_STATUS_LABEL,
  chipNodeId,
  initialStoryView,
  runningElapsedText,
  statusSeverity,
  storyRowDomId,
  storyViewReducer,
  verdictSeverity,
  verdictTarget,
  verdictText,
  type StoryMode,
} from "@/runtime/execution-story-view";
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from "./collapsible-root";
import { PendingIndicator } from "./pending-indicator";
import { useStoryInspectorStore } from "./story-inspector-context";
import styles from "./execution-story.module.css";

const ACTOR_ICON: Record<StoryActionIcon, LucideIcon> = {
  agent: BotIcon,
  controller: WorkflowIcon,
  search: SearchIcon,
  write: PenLineIcon,
  read: FileTextIcon,
  list: ListIcon,
  terminal: TerminalIcon,
  command: CommandIcon,
};

const MODE_OPTIONS: { label: string; value: StoryMode }[] = [
  { label: "Story", value: "story" },
  { label: "All events", value: "all-events" },
];

function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function StatusGlyph({ status, glyph }: { status: StoryStatusSymbol; glyph: string }) {
  return (
    <span className={styles.status} data-severity={statusSeverity(status)} role="img" aria-label={STORY_STATUS_LABEL[status]}>
      {status === "running" ? <PendingIndicator size="compact" /> : glyph}
    </span>
  );
}

export function ActorIcon({ actor }: { actor: StoryActor }) {
  const Icon = ACTOR_ICON[actor.icon];
  return (
    <Tooltip label={actor.tooltip} events={{ hover: true, focus: true, touch: false }} multiline maw={320}>
      <span className={styles.actor} data-role={actor.colorRole} role="img" aria-label={actor.tooltip} tabIndex={0}>
        <Icon size={14} aria-hidden />
      </span>
    </Tooltip>
  );
}

export function StorySegments({ segments }: { segments: readonly StorySegment[] }) {
  return segments.map((segment, index) =>
    segment.type === "pill" ? (
      <code key={index} className={styles.pill}>
        {segment.text}
      </code>
    ) : (
      <Fragment key={index}>{segment.text}</Fragment>
    ),
  );
}

function StoryRowItem({
  row,
  domId,
  selected,
  causal,
  time,
  onInspect,
}: {
  row: StoryRow;
  domId: string;
  selected: boolean;
  causal: boolean;
  time: string | undefined;
  onInspect: () => void;
}) {
  const messageRef = useRef<HTMLSpanElement>(null);
  const [revealed, setRevealed] = useState(false);
  const reveal = (): void => {
    const element = messageRef.current;
    setRevealed(Boolean(element && element.scrollWidth > element.clientWidth));
  };
  const conceal = (): void => setRevealed(false);

  return (
    <li className={styles.row} data-selected={selected || undefined} data-causal={causal || undefined} onClick={onInspect}>
      <ActorIcon actor={row.actor} />
      <UnstyledButton
        id={domId}
        className={styles.rowButton}
        aria-current={selected ? "true" : undefined}
        onFocus={reveal}
        onBlur={conceal}
        onClick={(event: MouseEvent) => {
          event.stopPropagation();
          onInspect();
        }}
      >
        <span className={styles.rowLabel}>{row.label}</span>
        <span className={styles.rowMessage}>
          <StatusGlyph status={row.status} glyph={row.statusGlyph} />
          <Tooltip label={row.message} opened={revealed} multiline maw={480} position="bottom-start">
            <span ref={messageRef} className={styles.messageText} onMouseEnter={reveal} onMouseLeave={conceal}>
              <StorySegments segments={row.segments} />
            </span>
          </Tooltip>
        </span>
        <span className={styles.time}>{time}</span>
        <ChevronRightIcon className={styles.rowChevron} size={14} aria-hidden />
      </UnstyledButton>
    </li>
  );
}

export function ExecutionStory({
  trace,
  messageId,
  threadId,
}: {
  trace: ExecutionTrace;
  messageId: string;
  threadId: string;
}): ReactElement {
  const store = useStoryInspectorStore();
  const inspection = useSyncExternalStore(store.subscribe, () => store.getState().inspections.get(messageId));
  const selectedRowId = useSyncExternalStore(store.subscribe, () => {
    const selection = store.getState().selection;
    return selection?.ownerId === messageId ? selection.rowId : undefined;
  });
  const running = trace.readiness !== "ready";
  const now = useTicker(running);
  const observed = useRef(new Map<string, number>());
  const [view, dispatch] = useReducer(storyViewReducer, trace, (initial) => initialStoryView(projectExecutionStory(initial)));
  const story = useMemo(
    () =>
      projectExecutionStory(trace, {
        mode: view.mode,
        ...(inspection ? { inspection } : {}),
        ...(running ? { now } : {}),
      }),
    [trace, view.mode, inspection, running, now],
  );
  if (view.settled !== (story.readiness === "ready")) {
    dispatch({ type: "sync", readiness: story.readiness, defaultExpanded: story.defaultExpanded });
  }

  useEffect(() => {
    store.sync(messageId, story, trace);
  }, [store, messageId, story, trace]);

  useEffect(
    () => () => {
      if (store.getState().selection?.ownerId === messageId) store.close();
    },
    [store, messageId],
  );

  useEffect(() => {
    if (!view.jump) return;
    const element = document.getElementById(storyRowDomId(messageId, view.jump.rowId));
    element?.scrollIntoView({ block: "nearest" });
    element?.focus({ preventScroll: true });
  }, [view.jump, messageId]);

  useEffect(() => {
    if (!selectedRowId) return;
    document.getElementById(storyRowDomId(messageId, selectedRowId))?.scrollIntoView({ block: "nearest" });
  }, [selectedRowId, messageId]);

  const observedAt = (nodeId: string): number => {
    const seen = observed.current.get(nodeId) ?? now;
    observed.current.set(nodeId, seen);
    return seen;
  };
  const elapsed = (nodeId: string | undefined, projected: string | undefined): string | undefined =>
    nodeId ? runningElapsedText(trace, nodeId, now, projected, observedAt) : projected;
  const inspect = (rowId: string): void => {
    dispatch({ type: "open" });
    store.open({ ownerId: messageId, threadId, rowId, story, trace });
  };
  const jump = (rowId: string | undefined): void => {
    dispatch(rowId ? { type: "jump", rowId } : { type: "open" });
  };
  const toggleFromRail = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest("[data-rail-control]")) return;
    dispatch({ type: "toggle" });
  };

  const { verdict } = story;
  const target = verdictTarget(verdict);
  const causalRowId = target?.kind === "select" ? target.rowId : undefined;
  const verdictContent =
    verdict.verdict === "Running" && verdict.activeSegments ? <StorySegments segments={verdict.activeSegments} /> : verdictText(verdict);

  return (
    <CollapsibleRoot
      className={styles.root}
      open={view.expanded}
      onOpenChange={() => dispatch({ type: "toggle" })}
      render={<section aria-label="Execution story" />}
    >
      <div className={styles.rail} onClick={toggleFromRail}>
        <ol className={styles.chips} aria-label={running ? "Stages in progress" : "Stages"}>
          {story.rail.map((chip, index) => {
            const time = chip.status === "running" ? elapsed(chipNodeId(chip, story.rows), chip.durationText) : chip.durationText;
            return (
              <li key={chip.id} className={styles.chipItem}>
                {chip.branchLabelBefore ? (
                  <span className={styles.connector}>›{chip.branchLabelBefore}›</span>
                ) : index > 0 ? (
                  <span className={styles.connector} aria-hidden>
                    ›
                  </span>
                ) : null}
                <UnstyledButton
                  data-rail-control=""
                  className={styles.chip}
                  data-active={chip.status === "running" || undefined}
                  onClick={() => jump(chip.firstRowId)}
                >
                  <span>{chip.label}</span>
                  <StatusGlyph status={chip.status} glyph={chip.statusGlyph} />
                  {time ? <span className={styles.time}>{time}</span> : null}
                </UnstyledButton>
              </li>
            );
          })}
        </ol>
        <div className={styles.railEnd}>
          {target ? (
            <UnstyledButton
              data-rail-control=""
              className={cx(styles.verdict, styles.verdictLink)}
              data-severity={verdictSeverity(verdict)}
              onClick={() => (target.kind === "select" ? inspect(target.rowId) : jump(target.rowId))}
            >
              <span className={styles.verdictText}>{verdictContent}</span>
              {target.kind === "select" ? <ChevronRightIcon size={12} aria-hidden /> : null}
            </UnstyledButton>
          ) : (
            <span className={styles.verdict} data-severity={verdictSeverity(verdict)}>
              <span className={styles.verdictText}>{verdictContent}</span>
            </span>
          )}
          {verdict.overallDurationText ? <span className={styles.time}>{verdict.overallDurationText}</span> : null}
          <CollapsibleTrigger
            data-rail-control=""
            className={styles.caret}
            aria-label={view.expanded ? "Collapse execution story" : "Expand execution story"}
          >
            <ChevronDownIcon className={styles.caretIcon} size={14} aria-hidden />
          </CollapsibleTrigger>
        </div>
      </div>
      <CollapsibleContent className={styles.panel}>
        <div className={styles.storyBody}>
          <SegmentedControl
            className={styles.mode}
            size="xs"
            data={MODE_OPTIONS}
            value={view.mode}
            onChange={(value) => dispatch({ type: "mode", mode: value === "all-events" ? "all-events" : "story" })}
            aria-label="Story detail"
          />
          <ol className={styles.rows} aria-label="Execution events">
            {story.rows.map((row) => (
              <StoryRowItem
                key={row.id}
                row={row}
                domId={storyRowDomId(messageId, row.id)}
                selected={row.id === selectedRowId}
                causal={row.id === causalRowId}
                time={row.status === "running" ? elapsed(row.nodeId, row.durationText) : row.durationText}
                onInspect={() => inspect(row.id)}
              />
            ))}
          </ol>
        </div>
      </CollapsibleContent>
    </CollapsibleRoot>
  );
}

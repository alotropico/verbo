import { Anchor, Button, Tabs, Text } from "@mantine/core";
import { redactDiagnostics } from "@shared/diagnostic-redaction";
import { ArrowLeftIcon, ChevronDownIcon, ChevronUpIcon, ClipboardListIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import type { StoryInspectorCommandView, StoryInspectorModelView, StoryRow } from "@shared/execution-story";
import { StatusMessage } from "@/components/StatusMessage";
import { copyText } from "@/lib/clipboard";
import {
  STORY_STATUS_LABEL,
  adjacentRowIds,
  eventCopyText,
  resolveRow,
  rowLabel,
  runCopyText,
  storyRowDomId,
} from "@/runtime/execution-story-view";
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from "./collapsible-root";
import { ActorIcon, StatusGlyph, StorySegments } from "./execution-story";
import { useStoryInspectorStore } from "./story-inspector-context";
import { TooltipIconButton } from "./tooltip-icon-button";
import styles from "./story-inspector.module.css";

const NOT_CAPTURED = "Not captured";
const EXPIRED = "Expired (retention window elapsed)";

function detailsNote(status: StoryInspectorModelView["detailsStatus"]): string | undefined {
  if (status === "expired") return `Detailed telemetry ${EXPIRED.toLowerCase()}.`;
  if (status === "not_captured") return "Detailed telemetry was not captured for this event.";
  return undefined;
}

function jsonText(value: unknown, emptyLabel: string): string {
  value = redactDiagnostics(value);
  if (value === undefined || value === null) return NOT_CAPTURED;
  if (typeof value === "string") return value;
  if (typeof value === "object" && Object.keys(value).length === 0) return emptyLabel;
  return JSON.stringify(value, null, 2);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.field}>
      <dt className={styles.fieldLabel}>{label}</dt>
      <dd className={styles.fieldValue}>{children}</dd>
    </div>
  );
}

function RowLink({ rows, rowId, onSelect }: { rows: readonly StoryRow[]; rowId: string; onSelect: (rowId: string) => void }) {
  const label = rowLabel(rows, rowId);
  if (!label) return <>{NOT_CAPTURED}</>;
  return (
    <Anchor component="button" type="button" size="xs" onClick={() => onSelect(rowId)}>
      {label} ›
    </Anchor>
  );
}

function CodeBlock({ text }: { text: string }) {
  return <pre className={styles.code}>{text}</pre>;
}

function RawPanel({ value }: { value: unknown }) {
  const text = jsonText(value, NOT_CAPTURED);
  return (
    <div className={styles.panelStack}>
      <Button
        className={styles.panelAction}
        size="compact-xs"
        variant="subtle"
        leftSection={<CopyIcon size={12} aria-hidden />}
        onClick={() => void copyText(text)}
      >
        Copy redacted object
      </Button>
      <CodeBlock text={text} />
      <Text size="xs" c="dimmed">Diagnostic view: credentials redacted; image payloads omitted. Stored records identify their capture policy.</Text>
    </div>
  );
}

function ModelPanels({
  view,
  rows,
  loading,
  onSelect,
}: {
  view: StoryInspectorModelView;
  rows: readonly StoryRow[];
  loading: boolean;
  onSelect: (rowId: string) => void;
}) {
  const missing = view.detailsStatus === "expired" ? EXPIRED : NOT_CAPTURED;
  const note = detailsNote(view.detailsStatus);
  return (
    <>
      <Tabs.Panel value="Overview" className={styles.panel}>
        {loading ? (
          <StatusMessage display="loading" size="xs" tone="info">
            Loading recorded details…
          </StatusMessage>
        ) : note ? (
          <Text size="xs" c="dimmed">
            {note}
          </Text>
        ) : null}
        <dl className={styles.fields}>
          <Field label="Agent">{view.agentRole}</Field>
          <Field label="Model">
            {view.modelName} · profile {view.modelProfileId}
          </Field>
          <Field label="Settings">{view.settingsSummary}</Field>
          <Field label="Usage">{view.usageSummary}</Field>
          <Field label="Duration">{view.durationSummary}</Field>
          <Field label="Workflow">{view.workflowSummary}</Field>
          <Field label="Requested by">
            {view.requestedByRowId ? <RowLink rows={rows} rowId={view.requestedByRowId} onSelect={onSelect} /> : NOT_CAPTURED}
          </Field>
          <Field label="Consumed by">
            {view.consumedByRowId ? <RowLink rows={rows} rowId={view.consumedByRowId} onSelect={onSelect} /> : NOT_CAPTURED}
          </Field>
        </dl>
      </Tabs.Panel>
      <Tabs.Panel value="Request" className={styles.panel}>
        {view.requestMessages.length > 0 ? (
          <ol className={styles.messages} aria-label="Messages sent to the provider">
            {view.requestMessages.map((message, index) => (
              <li key={index} className={styles.message}>
                <code className={styles.role}>{message.role}</code>
                {message.full === message.preview ? (
                  <CodeBlock text={message.full} />
                ) : (
                  <CollapsibleRoot className={styles.expandable}>
                    <Text size="xs" className={styles.preview}>
                      {message.preview}
                    </Text>
                    <CollapsibleTrigger className={styles.expandTrigger}>Show full text</CollapsibleTrigger>
                    <CollapsibleContent>
                      <CodeBlock text={message.full} />
                    </CollapsibleContent>
                  </CollapsibleRoot>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <Text size="xs" c="dimmed">
            Messages: {missing}
          </Text>
        )}
        <dl className={styles.fields}>
          <Field label="Tools offered">
            {view.offeredTools.length > 0
              ? view.offeredTools.map((tool) => (
                  <code key={tool} className={styles.pill}>
                    {tool}
                  </code>
                ))
              : view.requestMessages.length > 0
                ? "None offered"
                : missing}
          </Field>
        </dl>
      </Tabs.Panel>
      <Tabs.Panel value="Response" className={styles.panel}>
        <CodeBlock text={view.responseText || missing} />
      </Tabs.Panel>
      <Tabs.Panel value="Context" className={styles.panel}>
        <Text size="xs">{view.contextSummary}</Text>
        {view.contextManifest ? (
          <dl className={styles.fields}>
            {view.contextManifest.sections.map((section) => (
              <Field key={section.id} label={section.label}>
                ~{section.tokens.toLocaleString("en-US")} tokens
                {section.includedCount !== undefined ? ` · ${section.includedCount} included` : ""}
                {section.omittedCount ? ` · ${section.omittedCount} omitted` : ""}
              </Field>
            ))}
            <Field label="History">
              {view.contextManifest.historyIncludedCount} included · {view.contextManifest.historyOmittedCount} omitted
            </Field>
            <Field label="Tool results">
              {view.contextManifest.toolEventsCount} retained · {view.contextManifest.compactedToolCount ?? NOT_CAPTURED} compacted
            </Field>
            {view.contextManifest.imageCount !== undefined ? <Field label="Images">
              {view.contextManifest.imageCount} included{view.contextManifest.imageCount > 0 ? " · image token estimate unavailable; token totals cover text and wire schemas" : ""}
            </Field> : null}
            {view.contextManifest.omissions && Object.keys(view.contextManifest.omissions).length > 0 ? (
              <Field label="Omitted">
                {Object.entries(view.contextManifest.omissions)
                  .map(([source, count]) => `${source} ${count}`)
                  .join(", ")}
              </Field>
            ) : null}
          </dl>
        ) : null}
      </Tabs.Panel>
      <Tabs.Panel value="Raw" className={styles.panel}>
        <RawPanel value={view.rawObject} />
      </Tabs.Panel>
    </>
  );
}

function CommandPanels({
  view,
  rows,
  onSelect,
}: {
  view: StoryInspectorCommandView;
  rows: readonly StoryRow[];
  onSelect: (rowId: string) => void;
}) {
  return (
    <>
      <Tabs.Panel value="Arguments" className={styles.panel}>
        <dl className={styles.fields}>
          <Field label={view.kind === "controller" ? "Controller step" : "Tool"}>{view.toolName}</Field>
          {view.actionId ? <Field label="Action">{view.actionId}</Field> : null}
          <Field label="Resolved scope">{view.resolvedScope ?? NOT_CAPTURED}</Field>
          <Field label="Scope selection">{view.resolutionOrigin ?? NOT_CAPTURED}</Field>
          <Field label="Argument evidence">{view.argumentSource ?? (view.resolvedArgs !== undefined ? "Unified retrieval" : NOT_CAPTURED)}</Field>
          {view.priorAttemptRowId ? (
            <Field label="Prior attempt">
              <RowLink rows={rows} rowId={view.priorAttemptRowId} onSelect={onSelect} />
            </Field>
          ) : null}
        </dl>
        <Text size="xs" fw={500}>
          {view.kind === "controller" ? "Decision input" : "Submitted arguments"}
        </Text>
        <CodeBlock text={jsonText(view.submittedArgs, "No arguments submitted")} />
        {view.resolvedArgs !== undefined ? (
          <>
            <Text size="xs" fw={500}>Owner-resolved arguments</Text>
            <CodeBlock text={jsonText(view.resolvedArgs, NOT_CAPTURED)} />
          </>
        ) : null}
      </Tabs.Panel>
      <Tabs.Panel value="Result" className={styles.panel}>
        <dl className={styles.fields}>
          <Field label="Validation">{view.validationStatus}</Field>
          <Field label="Disposition">{view.disposition}</Field>
          {view.reasonCode ? <Field label="Reason">{view.reasonCode}</Field> : null}
          <Field label="Summary">{view.summary}</Field>
          <Field label="Receipt">{view.receiptId ?? NOT_CAPTURED}</Field>
          <Field label="Resources">
            {view.subjects.length > 0 ? (
              <ul className={styles.subjects}>
                {view.subjects.map((subject) => (
                  <li key={`${subject.role}:${subject.path}`}>
                    {subject.path} <span className={styles.subjectRole}>({subject.role})</span>
                  </li>
                ))}
              </ul>
            ) : (
              "None recorded"
            )}
          </Field>
          <Field label="Agent feedback">{view.agentFeedback}</Field>
          <Field label="Workflow">{view.workflowSummary}</Field>
        </dl>
      </Tabs.Panel>
      <Tabs.Panel value="Raw" className={styles.panel}>
        <RawPanel value={view.rawObject} />
      </Tabs.Panel>
    </>
  );
}

export function StoryInspectorDock() {
  const store = useStoryInspectorStore();
  const selection = useSyncExternalStore(store.subscribe, () => store.getState().selection);
  const ownerId = selection?.ownerId;
  const threadId = selection?.threadId;
  const readiness = selection?.story.readiness;
  const inspection = useSyncExternalStore(store.subscribe, () => (ownerId ? store.getState().inspections.get(ownerId) : undefined));
  const [failedOwner, setFailedOwner] = useState<string>();
  const [diagnosticRevision, setDiagnosticRevision] = useState(0);
  useEffect(() => window.verbo.diagnostics.onChanged(() => setDiagnosticRevision((revision) => revision + 1)), []);
  const [tab, setTab] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const opened = Boolean(selection);

  useEffect(() => {
    if (!ownerId || !threadId) return undefined;
    let cancelled = false;
    window.verbo.diagnostics
      .exchanges({ threadId, messageId: ownerId })
      .then((result) => {
        if (!cancelled) store.setInspection(ownerId, result);
      })
      .catch(() => {
        if (!cancelled) setFailedOwner(ownerId);
      });
    return () => {
      cancelled = true;
    };
  }, [store, ownerId, threadId, readiness, diagnosticRevision]);

  useEffect(() => {
    if (opened) rootRef.current?.focus({ preventScroll: true });
  }, [opened]);

  if (!selection) return null;
  const { rows } = selection.story;
  const row = resolveRow(rows, selection.rowId);
  const { previous, next } = row ? adjacentRowIds(rows, row.id) : {};
  const close = (): void => {
    const rowId = selection.rowId;
    store.close();
    document.getElementById(storyRowDomId(selection.ownerId, rowId))?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };
  const tabs: readonly string[] = row?.inspector.tabs ?? [];
  const activeTab = tab && tabs.includes(tab) ? tab : (tabs[0] ?? null);
  const loading = !inspection && failedOwner !== selection.ownerId;

  return (
    <aside ref={rootRef} className={styles.root} aria-label="Event inspector" tabIndex={-1} onKeyDown={onKeyDown}>
      <header className={styles.header}>
        <Button
          className={styles.back}
          size="compact-xs"
          variant="subtle"
          leftSection={<ArrowLeftIcon size={12} aria-hidden />}
          onClick={close}
        >
          Back to chat
        </Button>
        <div className={styles.toolbar}>
          <TooltipIconButton tooltip="Previous event" disabled={!previous} onClick={() => previous && store.select(previous)}>
            <ChevronUpIcon size={14} />
          </TooltipIconButton>
          <TooltipIconButton tooltip="Next event" disabled={!next} onClick={() => next && store.select(next)}>
            <ChevronDownIcon size={14} />
          </TooltipIconButton>
          <TooltipIconButton tooltip="Copy event" disabled={!row} onClick={() => row && void copyText(eventCopyText(row))}>
            <CopyIcon size={14} />
          </TooltipIconButton>
          <TooltipIconButton tooltip="Copy run" onClick={() => void copyText(runCopyText(selection.trace, selection.story))}>
            <ClipboardListIcon size={14} />
          </TooltipIconButton>
          <TooltipIconButton tooltip="Close inspector" onClick={close}>
            <XIcon size={14} />
          </TooltipIconButton>
        </div>
      </header>
      {row ? (
        <div className={styles.body}>
          <div className={styles.title}>
            <ActorIcon actor={row.actor} />
            <Text size="sm" fw={600}>
              {row.label} · {row.actor.name}
            </Text>
          </div>
          <p className={styles.summary}>
            <StatusGlyph status={row.status} glyph={row.statusGlyph} />
            <span>
              {STORY_STATUS_LABEL[row.status]} · <StorySegments segments={row.segments} />
            </span>
            {row.durationText ? <span className={styles.time}>{row.durationText}</span> : null}
          </p>
          {row.causalLinks.priorAttemptRowId && row.inspector.kind === "model" ? (
            <Text size="xs">
              Prior attempt: <RowLink rows={rows} rowId={row.causalLinks.priorAttemptRowId} onSelect={store.select} />
            </Text>
          ) : null}
          <Tabs value={activeTab} onChange={setTab} keepMounted={false} className={styles.tabs}>
            <Tabs.List>
              {tabs.map((name) => (
                <Tabs.Tab key={name} value={name} className={styles.tab}>
                  {name}
                </Tabs.Tab>
              ))}
            </Tabs.List>
            {row.inspector.kind === "model" ? (
              <ModelPanels view={row.inspector} rows={rows} loading={loading} onSelect={store.select} />
            ) : (
              <CommandPanels view={row.inspector} rows={rows} onSelect={store.select} />
            )}
          </Tabs>
        </div>
      ) : (
        <Text size="xs" c="dimmed" className={styles.body}>
          This event is no longer part of the run.
        </Text>
      )}
    </aside>
  );
}

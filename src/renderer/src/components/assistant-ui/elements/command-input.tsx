import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { Combobox, useCombobox } from "@mantine/core";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useSettingsResource } from "@/hooks/use-settings-resource";
import { commandSuggestions } from "@/runtime/command-suggestions";
import { cx } from "@/lib/cx";
import { PendingIndicator } from "./pending-indicator";
import styles from "./command-input.module.css";
import thread from "./thread.module.css";

type Props = {
  autoFocus: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
};

export function CommandInput({ autoFocus, onKeyDown }: Props): ReactElement {
  const aui = useAui();
  const text = useAuiState((state) => state.composer.text);
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const listId = useId();
  const selectedRow = useRef<HTMLDivElement>(null);
  const active = query !== null && query === text;
  const { data, loading, error } = useSettingsResource("commands/catalogue", () => window.verbo.commands.settings(), active);
  const options = useMemo(() => (active ? commandSuggestions(query, data) : []), [active, query, data]);
  const selected = options[index] ? index : 0;
  const awaitingActions = active && !data && /^\/action[ \t]+[\w.-]*$/iu.test(query);
  const opened = options.length > 0 || awaitingActions;
  const close = (): void => setQuery(null);
  const store = useCombobox({ opened, onDropdownClose: close });

  useLayoutEffect(() => aui.on("threads.selectionChanged", () => setQuery(null)), [aui]);
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected, query]);

  const suggest = (value: string): void => {
    setQuery(value.startsWith("/") ? value : null);
    setIndex(0);
  };

  const accept = (value: string): void => {
    aui.composer().setText(value);
    // A trailing space can start another completion, e.g. a file verb or action ID.
    suggest(value.endsWith(" ") ? value : "");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    const { key, currentTarget: field } = event;
    if (
      !opened ||
      (!options.length && key !== "Escape") ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.nativeEvent.isComposing ||
      field.selectionStart !== text.length ||
      !["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)
    ) {
      onKeyDown(event);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (key === "Escape") close();
    else if (key === "ArrowDown" || key === "ArrowUp") {
      setIndex((selected + (key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else {
      accept(options[selected].insert);
    }
  };

  return (
    <Combobox store={store} position="top" offset={14} onOptionSubmit={accept}>
      <Combobox.Target withKeyboardNavigation={false} withAriaAttributes={false}>
        <ComposerPrimitive.Input
          placeholder="What's on your mind?"
          className={cx("aui-composer-input", thread.composerInput)}
          rows={1}
          autoFocus={autoFocus}
          enterKeyHint="send"
          aria-label="Message input"
          aria-autocomplete="list"
          aria-controls={opened ? listId : undefined}
          aria-haspopup="listbox"
          aria-activedescendant={options.length ? listId + "-" + selected : undefined}
          onChange={({ currentTarget }) => suggest(currentTarget.value)}
          onSelect={({ currentTarget }) => {
            if (currentTarget.selectionStart !== currentTarget.value.length) close();
          }}
          onBlur={close}
          onKeyDown={handleKeyDown}
        />
      </Combobox.Target>
      <Combobox.Dropdown>
        <Combobox.Options id={listId} aria-label="Slash commands" className={styles.options}>
          {options.map(({ command, description, insert }, i) => (
            <Combobox.Option
              key={command}
              id={listId + "-" + i}
              ref={i === selected ? selectedRow : undefined}
              value={insert}
              selected={i === selected}
              aria-selected={i === selected}
              className={styles.option}
            >
              <span className={styles.command}>{command}</span>
              <span className={styles.description}>{description}</span>
            </Combobox.Option>
          ))}
        </Combobox.Options>
        {awaitingActions ? (
          <Combobox.Empty role="status">
            {loading || !error ? (
              <>
                <PendingIndicator size="compact" /> Loading actions…
              </>
            ) : (
              "Actions unavailable. Try typing /action again."
            )}
          </Combobox.Empty>
        ) : (
          <Combobox.Footer className={styles.hints}>
            <span>↑ ↓ Navigate</span>
            <span>Enter or Tab to complete</span>
            <span>Esc Close</span>
          </Combobox.Footer>
        )}
      </Combobox.Dropdown>
    </Combobox>
  );
}

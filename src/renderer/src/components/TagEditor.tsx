import type { ReactElement } from "react";
import { Pill, TagsInput, type TagsInputProps } from "@mantine/core";
import { useUncontrolled } from "@mantine/hooks";

/** Fixed tags share the input with editable tags and cannot be removed, including by keyboard. */
export function TagEditor({
  fixedValues = [],
  value,
  defaultValue,
  onChange,
  maxTags,
  ...props
}: TagsInputProps & { fixedValues?: string[] }): ReactElement {
  const [editable, change] = useUncontrolled({ value, defaultValue, finalValue: [], onChange });
  const fixed = new Set(fixedValues.map((item) => item.toLowerCase()));
  return (
    <TagsInput
      {...props}
      value={[...fixedValues, ...editable.filter((item) => !fixed.has(item.toLowerCase()))]}
      maxTags={maxTags === undefined ? undefined : maxTags + fixedValues.length}
      onChange={(items) => change(items.filter((item) => !fixed.has(item.toLowerCase())))}
      renderPill={({ value: item, onRemove, disabled }) => (
        <Pill
          key={item}
          withRemoveButton={!fixed.has(String(item).toLowerCase()) && !disabled}
          onRemove={onRemove}
          title={fixed.has(String(item).toLowerCase()) ? "Fixed alias" : undefined}
        >
          {item}
        </Pill>
      )}
    />
  );
}

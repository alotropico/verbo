import { Loader } from "@mantine/core";
import type { ReactElement } from "react";
import styles from "./pending-indicator.module.css";

export function PendingIndicator({
  label,
  size = "default",
}: {
  label?: string;
  size?: "default" | "compact";
}): ReactElement {
  return (
    <Loader
      className={styles.indicator}
      size={size === "compact" ? 12 : 18}
      color="currentColor"
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={!label || undefined}
    />
  );
}

import { useAui } from "@assistant-ui/react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import type { ReactElement } from "react";
import { ThreadList } from "@/components/assistant-ui/elements/thread-list.aui";
import { useSettingsResource } from "@/hooks/use-settings-resource";
import { cx } from "@/lib/cx";
import { VerboMark } from "@/components/VerboMark";
import { useSettingsNavigation } from "@/components/settings-navigation-context";
import { PanelLeftIcon } from "lucide-react";
import styles from "./threadlist-sidebar.module.css";

export function ThreadListSidebar({
  onToggle,
}: {
  onToggle: () => void;
}): ReactElement {
  const aui = useAui();
  const { recordChat } = useSettingsNavigation();
  const { data: version } = useSettingsResource("app/version", async () => (await window.verbo.updates.snapshot()).version);

  return (
    <>
      <div className={styles.headerRow}>
        <UnstyledButton
          className={styles.identity}
          aria-label="New chat"
          onClick={() => {
            recordChat(null);
            aui.threads().switchToNewThread();
          }}
        >
          <VerboMark className={styles.mark} />
          <span className={styles.brand}>
            verbo<span className={styles.brandDot}>.</span>
          </span>
        </UnstyledButton>
        {version && (
          <span className={styles.version} title={version}>
            v{version}
          </span>
        )}
        <ActionIcon
          variant="transparent"
          aria-label="Toggle Sidebar"
          onClick={onToggle}
        >
          <PanelLeftIcon size={18} />
        </ActionIcon>
      </div>
      <div className={cx("aui-sidebar-content", styles.content)}>
        <ThreadList />
      </div>
    </>
  );
}

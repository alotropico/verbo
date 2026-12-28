import { Loader, Menu, Modal, UnstyledButton } from "@mantine/core";
import { ImagePlusIcon, RefreshCwIcon, ZoomInIcon } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import type { ThreadMiniature } from "@shared/storage-ipc";
import { miniaturePair, miniatureSwatches } from "@shared/miniature-palette";
import { placeholderSeed } from "@shared/thread-title";
import { publishCommandStatus } from "@/runtime/command-status";
import styles from "./thread-miniature.module.css";

type Props = { id: string; title: string };

function MiniaturePreview({ id, title, thumbnail, close }: Props & { thumbnail: string; close: () => void }): ReactElement {
  const [original, setOriginal] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void window.verbo.storage.readMiniature(id, "original").then(
      ({ src }) => {
        if (active) setOriginal(src);
      },
      () => {}, // Keep the already loaded thumbnail if the original is unavailable.
    );
    return () => {
      active = false;
    };
  }, [id, thumbnail]);

  return (
    <Modal opened onClose={close} title={title} centered size="35.125rem" closeButtonProps={{ "aria-label": "Close image preview" }}>
      <img className={styles.preview} src={original ?? thumbnail} alt={`Chat image for ${title}`} onError={() => setOriginal(null)} />
    </Modal>
  );
}

export function ChatMiniature({ id, title }: Props): ReactElement {
  const [image, setImage] = useState<ThreadMiniature | null>(null);
  const [requested, setRequested] = useState(false);
  const [open, setOpen] = useState<"menu" | "preview" | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const busy = requested || !!image?.generating || (!image && !window.verbo.runner.available);
  const src = image?.src === broken ? null : image?.src;
  // Wait for the saved image lookup before allowing a click to start generation.
  const disabled = window.verbo.runner.available || !image || (busy && !src);
  const label = !image ? "Loading miniature" : src ? "View original image" : busy ? "Generating miniature" : "Generate miniature";
  const [ink, paper] = miniaturePair(image?.paletteIndex ?? 0);

  useEffect(() => {
    if (window.verbo.runner.available) return;
    let revision = 0;
    const refresh = async (): Promise<void> => {
      const current = ++revision;
      const state = await window.verbo.storage.readMiniature(id).catch(() => ({ src: null, generating: false, paletteIndex: 0 }));
      if (current === revision) setImage(state);
    };
    const unsubscribe = window.verbo.storage.onMiniatureChanged((changed) => {
      if (changed === id) void refresh();
    });
    void refresh();
    return () => {
      ++revision;
      unsubscribe();
    };
  }, [id]);

  const regenerate = async (): Promise<void> => {
    if (busy) return;
    setRequested(true);
    const saved = await window.verbo.storage.generateMiniature(id).catch(() => false);
    setRequested(false);
    if (!saved) publishCommandStatus({ status: "error", summary: "Alo couldn’t generate a miniature. Right-click the disc to retry." });
  };

  const button = (
    <UnstyledButton
      type="button"
      data-slot="chat-miniature"
      className={styles.disc}
      aria-label={`${label} for ${title}`}
      aria-haspopup={src ? "dialog" : undefined}
      aria-busy={busy}
      title={src ? "View original image · Right-click for options" : label}
      disabled={disabled}
      onClick={src ? () => setOpen("preview") : regenerate}
      style={
        {
          "--angle": `${placeholderSeed(id) % 360}deg`,
          "--miniature-ink": miniatureSwatches[ink],
          "--miniature-paper": miniatureSwatches[paper],
        } as CSSProperties
      }
    >
      {src && <img className={styles.image} src={src} alt="" draggable={false} onError={() => setBroken(src)} />}
      <span className={styles.overlay} aria-hidden="true">
        {busy ? <Loader size={16} color="currentColor" aria-hidden /> : src ? <ZoomInIcon size={16} /> : <ImagePlusIcon size={18} />}
      </span>
    </UnstyledButton>
  );

  return (
    <>
      <Menu
        opened={open === "menu"}
        onChange={(opened) => setOpen((current) => (opened ? "menu" : current === "menu" ? null : current))}
        position="bottom-start"
        offset={5}
        withinPortal
      >
        <Menu.ContextMenu disabled={disabled}>{button}</Menu.ContextMenu>
        <Menu.Dropdown className={styles.menu}>
          <Menu.Item disabled={busy} onClick={regenerate} leftSection={busy ? <Loader size={15} color="currentColor" aria-hidden /> : <RefreshCwIcon size={15} />}>
            {busy ? "Generating…" : src ? "Regenerate miniature" : "Generate miniature"}
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      {open === "preview" && src && <MiniaturePreview id={id} title={title} thumbnail={src} close={() => setOpen(null)} />}
    </>
  );
}

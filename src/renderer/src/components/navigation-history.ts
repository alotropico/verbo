export type StatsTab = "overview" | "performance";
// A null id means the New chat screen, even after its draft becomes a saved thread.
export type Page =
  | { kind: "stats"; tab: StatsTab }
  | { kind: "archive" }
  | { kind: "chat"; id: string | null }
  | { kind: "settings"; tab: string; subtab?: string };

export type NavigationHistory = {
  entries: Page[];
  index: number;
};

export function startHistory(id: string | null): NavigationHistory {
  return { entries: [{ kind: "chat", id }], index: 0 };
}

function samePage(a: Page, b: Page): boolean {
  if (a.kind === "stats") return b.kind === "stats" && a.tab === b.tab;
  if (a.kind === "archive") return b.kind === "archive";
  if (a.kind === "chat") return b.kind === "chat" && a.id === b.id;
  return b.kind === "settings" && a.tab === b.tab && a.subtab === b.subtab;
}

export function visit(history: NavigationHistory, page: Page): NavigationHistory {
  if (samePage(history.entries[history.index], page)) return history;
  const entries = history.entries.slice(0, history.index + 1);
  entries.push(page);
  return { entries, index: entries.length - 1 };
}

// Removed chats can leave two identical destinations next to each other.
export function historyTarget(history: NavigationHistory, direction: -1 | 1, available: (id: string) => boolean): number | null {
  const { entries, index } = history;
  for (let i = index + direction; i >= 0 && i < entries.length; i += direction) {
    const page = entries[i];
    if (samePage(page, entries[index])) continue;
    if (page.kind === "chat" && page.id !== null && !available(page.id)) continue;
    return i;
  }
  return null;
}

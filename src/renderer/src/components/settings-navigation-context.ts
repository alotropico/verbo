import { createContext, useContext } from "react";
import type { StatsTab } from "./navigation-history";
export type Navigation = {
  statsTab: StatsTab | null;
  openStats: (tab?: StatsTab) => void;
  opened: boolean;
  chatHidden: boolean;
  archiveOpened: boolean;
  archivedChat: boolean;
  openArchive: () => void;
  openSavedChat: (id: string) => void;
  tab: string;
  module: string;
  modelRole: string;
  promptRole: string;
  selectModelRole: (role: string) => void;
  selectPromptRole: (role: string) => void;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
  recordChat: (id: string | null) => void;
  showChat: () => void;
  openSettings: (target?: { tab?: string; module?: string }) => void;
  selectTab: (tab: string) => void;
  selectModule: (module: string) => void;
};
export const SettingsNavigationContext = createContext<Navigation | null>(null);

export function useSettingsNavigation(): Navigation {
  const navigation = useContext(SettingsNavigationContext);
  if (!navigation) throw new Error("SettingsNavigationProvider is missing.");
  return navigation;
}

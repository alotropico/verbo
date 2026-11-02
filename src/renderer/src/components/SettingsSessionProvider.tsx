import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { SettingsSession } from "@/runtime/settings-session";
import { SettingsSessionContext } from "@/hooks/settings-session-context";
import { notify } from "@/lib/notify";

const notifySaved = (): void =>
  notify({ id: "settings-saved", message: "Changes saved", tone: "success" });

export function SettingsSessionProvider({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const [session] = useState(() => new SettingsSession(notifySaved));
  useEffect(() => {
    const flush = (): void => {
      void session.flush();
    };
    const entitiesChanged = (): void => session.invalidateResources("entities/");
    window.addEventListener("blur", flush);
    window.addEventListener("verbo:entities-changed", entitiesChanged);
    return () => {
      window.removeEventListener("blur", flush);
      window.removeEventListener("verbo:entities-changed", entitiesChanged);
      flush();
    };
  }, [session]);
  return (
    <SettingsSessionContext value={session}>{children}</SettingsSessionContext>
  );
}

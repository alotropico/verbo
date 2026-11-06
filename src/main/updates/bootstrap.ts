import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createUpdateController, type UpdateController, type UpdateDriver } from "./controller";
import { updateUnavailableReason } from "./eligibility";
import { verifyUpdateSignature } from "./signature";

export async function startApplicationUpdates({
  version,
  resources,
  packaged,
  isolated,
  beforeInstall,
}: {
  version: string;
  resources: string;
  packaged: boolean;
  isolated: boolean;
  beforeInstall: () => Promise<void>;
}): Promise<{ controller: UpdateController; stop: () => void }> {
  let metadata: string | undefined;
  try {
    metadata = readFileSync(join(resources, "app-update.yml"), "utf8");
  } catch {
    /* Missing metadata is an unavailable capability. */
  }
  const reason = updateUnavailableReason({
    platform: process.platform,
    packaged,
    isolated,
    portable: !!(process.env.PORTABLE_EXECUTABLE_DIR || process.env.PORTABLE_EXECUTABLE_FILE),
    installed: existsSync(join(dirname(process.execPath), "Uninstall verbo.exe")),
    metadata,
  });
  if (reason) return { controller: createUpdateController({ version, unavailableReason: reason }), stop: () => {} };
  const { NsisUpdater } = await import("electron-updater");
  const updater = new NsisUpdater();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.verifyUpdateCodeSignature = verifyUpdateSignature;
  updater.on("error", (error) => console.warn("Update operation failed:", error.message));
  const driver: UpdateDriver = {
    check: async () => {
      const result = await updater.checkForUpdates();
      if (!result) throw new Error("No update result.");
      return { available: result.isUpdateAvailable, version: result.updateInfo.version };
    },
    download: async () => {
      if (!(await updater.downloadUpdate()).length) throw new Error("No verified download.");
    },
    install: () => updater.quitAndInstall(true, true),
    progress: (receive) => {
      const listener = (value: { percent: number }): void => receive(value.percent);
      updater.on("download-progress", listener);
      return () => {
        updater.removeListener("download-progress", listener);
      };
    },
    errors: (receive) => {
      updater.on("error", receive);
      return () => {
        updater.removeListener("error", receive);
      };
    },
  };
  const controller = createUpdateController({ version, driver, beforeInstall });
  const first = setTimeout(() => {
    void controller.act("check");
  }, 30_000);
  const interval = setInterval(
    () => {
      void controller.act("check");
    },
    6 * 60 * 60 * 1000,
  );
  first.unref();
  interval.unref();
  return {
    controller,
    stop: () => {
      clearTimeout(first);
      clearInterval(interval);
      controller.dispose();
    },
  };
}

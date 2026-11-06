import { UpdatePhase, updateSnapshotSchema, type UpdateAction, type UpdateSnapshot } from "../../shared/updates";

export type UpdateDriver = {
  check: () => Promise<{ available: boolean; version: string }>;
  download: () => Promise<void>;
  install: () => void;
  progress: (receive: (percent: number) => void) => () => void;
  errors: (receive: (error: unknown) => void) => () => void;
};
export type UpdateController = {
  snapshot: () => UpdateSnapshot;
  act: (action: UpdateAction) => Promise<UpdateSnapshot>;
  subscribe: (receive: (value: UpdateSnapshot) => void) => () => void;
  dispose: () => void;
};

export function createUpdateController({
  version,
  unavailableReason,
  driver,
  beforeInstall = async () => {},
}: {
  version: string;
  unavailableReason?: string;
  driver?: UpdateDriver;
  beforeInstall?: () => Promise<void>;
}): UpdateController {
  let state: UpdateSnapshot = {
    phase: driver && !unavailableReason ? UpdatePhase.Idle : UpdatePhase.Unavailable,
    version,
    message:
      unavailableReason ??
      (driver
        ? "Updates are checked automatically. Downloads and restarts require your choice."
        : "Updates are unavailable in this build."),
    canCheck: false,
    canDownload: false,
    canInstall: false,
  };
  let pending = false,
    disposed = false;
  const listeners = new Set<(value: UpdateSnapshot) => void>();
  const snapshot = (): UpdateSnapshot =>
    updateSnapshotSchema.parse({
      ...state,
      canCheck: !!driver && !pending && state.phase !== UpdatePhase.Unavailable && state.phase !== UpdatePhase.Installing,
      canDownload: !!driver && !pending && !!state.availableVersion && [UpdatePhase.Available, UpdatePhase.Error].includes(state.phase),
      canInstall: !!driver && !pending && state.phase === UpdatePhase.Ready,
    });
  const publish = (patch: Partial<UpdateSnapshot>): void => {
    if (disposed) return;
    state = { ...state, ...patch };
    const value = snapshot();
    for (const receive of listeners) {
      try {
        receive(value);
      } catch {
        listeners.delete(receive);
      }
    }
  };
  const failure = (error: unknown): void => {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    publish({
      phase: UpdatePhase.Error,
      progress: undefined,
      message:
        code === "ERR_UPDATER_INVALID_SIGNATURE" || code === "ERR_UPDATER_CHECKSUM_MISMATCH"
          ? "The update could not be verified and was not installed. Check again or use the release downloads."
          : "The update operation could not finish. Check your connection and try again; your current version is unchanged.",
    });
  };
  const unsubscribe = driver
    ? [
        driver.progress((percent) => {
          if (state.phase === UpdatePhase.Downloading && Number.isFinite(percent))
            publish({ progress: Math.max(0, Math.min(100, percent)) });
        }),
        driver.errors(failure),
      ]
    : [];
  return {
    snapshot,
    subscribe: (receive) => {
      listeners.add(receive);
      return () => {
        listeners.delete(receive);
      };
    },
    act: async (action) => {
      const before = snapshot();
      if (
        disposed ||
        !driver ||
        pending ||
        !(action === "check" ? before.canCheck : action === "download" ? before.canDownload : before.canInstall)
      )
        return before;
      pending = true;
      try {
        if (action === "check") {
          publish({ phase: UpdatePhase.Checking, message: "Checking for updates…", progress: undefined, availableVersion: undefined });
          const found = await driver.check();
          const candidate = updateSnapshotSchema.shape.availableVersion.unwrap().parse(found.version);
          publish({
            phase: found.available ? UpdatePhase.Available : UpdatePhase.Idle,
            checkedAt: new Date().toISOString(),
            availableVersion: found.available ? candidate : undefined,
            message: found.available ? `Version ${candidate} is available.` : "You’re up to date.",
          });
        } else if (action === "download") {
          publish({ phase: UpdatePhase.Downloading, progress: 0, message: `Downloading version ${state.availableVersion}…` });
          await driver.download();
          publish({
            phase: UpdatePhase.Ready,
            progress: 100,
            message: `Version ${state.availableVersion} is verified and ready. Save any unsent text before restarting.`,
          });
        } else {
          publish({ phase: UpdatePhase.Installing, message: "Preparing to restart and install the update…" });
          let prepared = false;
          try {
            await beforeInstall();
            prepared = true;
          } catch (error) {
            publish({
              phase: UpdatePhase.Ready,
              message: error instanceof Error ? error.message.slice(0, 1000) : "Finish active work before restarting to update.",
            });
          }
          if (prepared) driver.install();
        }
      } catch (error) {
        failure(error);
      } finally {
        pending = false;
        publish({});
      }
      return snapshot();
    },
    dispose: () => {
      disposed = true;
      for (const stop of unsubscribe) stop();
      listeners.clear();
    },
  };
}

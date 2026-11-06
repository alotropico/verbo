export function createUpdateShutdown({
  busy,
  stopAdmission,
  stopProcesses,
  stopServices,
}: {
  busy: () => boolean;
  stopAdmission: () => void;
  stopProcesses: () => Promise<void>;
  stopServices: () => Promise<void>;
}): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return async () => {
    if (busy()) throw new Error("Finish or cancel active chats and save pending replies before restarting to update.");
    if (pending) return pending;
    stopAdmission();
    pending = (async () => {
      await stopProcesses();
      await stopServices();
    })();
    return pending;
  };
}

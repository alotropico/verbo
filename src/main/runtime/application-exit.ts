export function createApplicationExitGate(): { begin: () => void; assertOpen: () => void } {
  let stopping = false;
  return {
    begin: () => {
      stopping = true;
    },
    assertOpen: () => {
      if (stopping) throw new Error("Verbo is restarting to install an update. Your queued messages are retained.");
    },
  };
}
export const applicationExitGate = createApplicationExitGate();

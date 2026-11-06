import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { updateActionSchema, updateSnapshotSchema } from "../../shared/updates";
import { applicationUpdates } from "../updates/service";

export function registerUpdateIpc(window: BrowserWindow): void {
  const trusted = (event: IpcMainInvokeEvent): void => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Untrusted IPC sender or frame");
  };
  ipcMain.handle(IPC_CHANNELS.updatesSnapshot, (event) => {
    trusted(event);
    return updateSnapshotSchema.parse(applicationUpdates().snapshot());
  });
  ipcMain.handle(IPC_CHANNELS.updatesAction, (event, payload: unknown) => {
    trusted(event);
    return applicationUpdates().act(updateActionSchema.parse(payload));
  });
  const stop = applicationUpdates().subscribe((snapshot) => {
    if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.updatesChanged, snapshot);
  });
  window.once("closed", () => {
    stop();
    ipcMain.removeHandler(IPC_CHANNELS.updatesSnapshot);
    ipcMain.removeHandler(IPC_CHANNELS.updatesAction);
  });
}

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { getDatabase } from "../db/database";
import { updateDiagnosticSettings } from "../services/diagnostic-settings";
import { clearDiagnosticIssue, diagnosticStatus, maintainDiagnostics } from "../runtime/diagnostic-maintenance";
import { subscribeDiagnosticCleanup } from "../runtime/diagnostic-storage";

function assertTrustedWindow(event: IpcMainInvokeEvent, window: BrowserWindow): void {
  if (event.sender !== window.webContents) throw new Error("Untrusted IPC sender");
  if (event.senderFrame !== window.webContents.mainFrame) throw new Error("Untrusted IPC frame");
}

export function registerDiagnosticIpc(mainWindow: BrowserWindow): void {
  const unsubscribe = subscribeDiagnosticCleanup((database) => {
    if (database === getDatabase() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(IPC_CHANNELS.diagnosticsChanged);
  });
  mainWindow.once("closed", unsubscribe);
  ipcMain.handle(IPC_CHANNELS.diagnosticsStatus, (event) => {
    assertTrustedWindow(event, mainWindow);
    maintainDiagnostics(getDatabase());
    return diagnosticStatus(getDatabase());
  });
  ipcMain.handle(IPC_CHANNELS.diagnosticsConfigure, (event, input: unknown) => {
    assertTrustedWindow(event, mainWindow);
    updateDiagnosticSettings(input);
    maintainDiagnostics(getDatabase());
    return diagnosticStatus(getDatabase());
  });
  ipcMain.handle(IPC_CHANNELS.diagnosticsClear, (event) => {
    assertTrustedWindow(event, mainWindow);
    updateDiagnosticSettings({ exactCapture: false });
    const result = maintainDiagnostics(getDatabase(), true);
    clearDiagnosticIssue();
    return { ...diagnosticStatus(getDatabase()), deletedRows: result.deletedRows, protectedTurns: result.protectedTurns };
  });
}

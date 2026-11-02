import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { visualScenarioIdSchema } from "../../shared/visual-runner";
import { commandReceiptRequestSchema, type CommandReceipt } from "../../shared/command-receipts";
import { aloDataAsync } from "../alo/data-client";
import { fetchThread, initializeThread } from "../services/conversations";
import type { VisualRunnerSession } from "./session";

// Positive allowlist: adding a normal settings/effect IPC never silently enables it here.
export const RUNNER_IPC_ALLOWED = new Set<string>([
  IPC_CHANNELS.modelExchanges,
  IPC_CHANNELS.commandsReceipt,
  IPC_CHANNELS.runnerInfo,
  IPC_CHANNELS.runnerStart,
  IPC_CHANNELS.runnerSnapshot,
  IPC_CHANNELS.runnerStop,
  IPC_CHANNELS.windowState,
  IPC_CHANNELS.windowMinimize,
  IPC_CHANNELS.windowToggleMaximize,
  IPC_CHANNELS.windowClose,
  IPC_CHANNELS.threadsList,
  IPC_CHANNELS.threadsFetch,
  IPC_CHANNELS.threadsInitialize,
  IPC_CHANNELS.threadsGenerateTitle,
  IPC_CHANNELS.messagesLoad,
  IPC_CHANNELS.messagesAppend,
  IPC_CHANNELS.settingsGet,
  IPC_CHANNELS.turnSnapshot,
  IPC_CHANNELS.turnRetrySaving,
  IPC_CHANNELS.queueList,
  IPC_CHANNELS.contextEstimate,
]);

export function registerVisualRunnerIpc(window: BrowserWindow, runner: VisualRunnerSession): void {
  const trusted = (event: IpcMainInvokeEvent): void => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Untrusted runner IPC sender.");
  };
  for (const channel of Object.values(IPC_CHANNELS)) {
    if (RUNNER_IPC_ALLOWED.has(channel)) continue;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event) => {
      trusted(event);
      throw new Error("This operation is unavailable in the isolated visible runner.");
    });
  }
  const ownedThread = (id: string): string => {
    if (!runner.ownsThread(id)) throw new Error("Thread is not owned by this runner session.");
    return id;
  };
  ipcMain.removeHandler(IPC_CHANNELS.commandsReceipt);
  ipcMain.handle(IPC_CHANNELS.commandsReceipt, (event, input: unknown) => {
    trusted(event);
    const data = commandReceiptRequestSchema.parse(input);
    return aloDataAsync<CommandReceipt | null>(
      "receipts.read",
      { receiptId: data.receiptId, offset: data.offset },
      ownedThread(data.threadId),
    );
  });
  ipcMain.removeHandler(IPC_CHANNELS.threadsInitialize);
  ipcMain.handle(IPC_CHANNELS.threadsInitialize, (event, input: unknown) => {
    trusted(event);
    return initializeThread(ownedThread(z.string().uuid().parse(input)));
  });
  ipcMain.removeHandler(IPC_CHANNELS.threadsGenerateTitle);
  ipcMain.handle(IPC_CHANNELS.threadsGenerateTitle, (event, input: unknown) => {
    trusted(event);
    const data = z
      .object({ threadId: z.string().uuid(), messages: z.array(z.unknown()).max(6) })
      .strict()
      .parse(input);
    return fetchThread(ownedThread(data.threadId)).title;
  });
  ipcMain.handle(IPC_CHANNELS.runnerInfo, (event) => {
    trusted(event);
    return runner.info();
  });
  ipcMain.handle(IPC_CHANNELS.runnerStart, (event, input: unknown) => {
    trusted(event);
    return runner.start(z.object({ scenarioId: visualScenarioIdSchema }).strict().parse(input).scenarioId);
  });
  ipcMain.handle(IPC_CHANNELS.runnerSnapshot, (event, input: unknown) => {
    trusted(event);
    return runner.snapshot(z.object({ runId: z.string().uuid().optional() }).strict().parse(input).runId);
  });
  ipcMain.handle(IPC_CHANNELS.runnerStop, (event, input: unknown) => {
    trusted(event);
    return runner.stop(z.object({ runId: z.string().uuid(), turnId: z.string().uuid().optional() }).strict().parse(input));
  });
}

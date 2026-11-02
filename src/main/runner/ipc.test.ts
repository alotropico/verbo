import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { createVisualRunnerSession } from "./session";

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (event: IpcMainInvokeEvent, input?: unknown) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, input?: unknown) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));
vi.mock("../services/conversations", () => ({ initializeThread: vi.fn(), fetchThread: () => ({ title: "fixed" }) }));
vi.mock("../alo/data-client", () => ({ aloDataAsync: vi.fn(async () => null) }));
import { aloDataAsync } from "../alo/data-client";
import { registerVisualRunnerIpc } from "./ipc";

describe("visible runner main-window IPC", () => {
  function fixture(): { ensureModel: () => Promise<void>; trusted: IpcMainInvokeEvent } {
    handlers.clear();
    const ensureModel = vi.fn(async () => {});
    const runner = createVisualRunnerSession({
      sessionId: randomUUID(),
      model: "unchanged",
      platform: "win32",
      ensureModel,
      createThread: () => {},
      busy: () => false,
      turnActive: () => false,
      cancel: () => false,
      modelCalls: () => 0,
      record: () => {},
    });
    const window = { webContents: { mainFrame: {} } } as BrowserWindow;
    registerVisualRunnerIpc(window, runner);
    const trusted = { sender: window.webContents, senderFrame: window.webContents.mainFrame } as IpcMainInvokeEvent;
    return { ensureModel, trusted };
  }
  it("requires the trusted main frame and strict fixed start payload", async () => {
    const f = fixture();
    const start = handlers.get(IPC_CHANNELS.runnerStart)!;
    expect(() => start({ ...f.trusted, senderFrame: {} } as IpcMainInvokeEvent, { scenarioId: "env-platform" })).toThrow(/Untrusted/u);
    expect(() => start(f.trusted, { scenarioId: "env-platform", prompt: "do other work", path: "C:/outside" })).toThrow();
    expect(f.ensureModel).not.toHaveBeenCalled();
    await expect(start(f.trusted, { scenarioId: "env-platform" })).resolves.toMatchObject({ state: "ready" });
  });
  it("denies settings, permission/root changes, file pickers, arbitrary commands, services and unbound Stop", () => {
    const f = fixture();
    for (const channel of [
      IPC_CHANNELS.settingsSet,
      IPC_CHANNELS.projectsAdd,
      IPC_CHANNELS.projectsWriteSet,
      IPC_CHANNELS.operationsConfirm,
      IPC_CHANNELS.filesPick,
      IPC_CHANNELS.commandsRun,
      IPC_CHANNELS.servicesStart,
      IPC_CHANNELS.turnCancel,
      IPC_CHANNELS.ollamaWelcomeLine,
    ])
      expect(() => handlers.get(channel)!(f.trusted, { path: "C:/outside" })).toThrow(/unavailable/u);
    expect(f.ensureModel).not.toHaveBeenCalled();
  });
  it("reads receipts only for an owned conversation through the trusted main frame", async () => {
    const f = fixture();
    vi.mocked(aloDataAsync).mockClear();
    const run = await handlers.get(IPC_CHANNELS.runnerStart)!(f.trusted, { scenarioId: "env-platform" }) as { threadId: string };
    const receipt = handlers.get(IPC_CHANNELS.commandsReceipt)!;
    const input = { receiptId: "receipt", threadId: run.threadId };
    expect(() => receipt({ ...f.trusted, senderFrame: {} } as IpcMainInvokeEvent, input)).toThrow(/Untrusted/u);
    expect(() => receipt(f.trusted, { ...input, threadId: randomUUID() })).toThrow(/not owned/u);
    expect(() => receipt(f.trusted, { ...input, offset: -1 })).toThrow();
    expect(aloDataAsync).not.toHaveBeenCalled();
    await expect(receipt(f.trusted, input)).resolves.toBeNull();
    expect(aloDataAsync).toHaveBeenCalledExactlyOnceWith("receipts.read", { receiptId: "receipt", offset: 0 }, run.threadId);
  });
});

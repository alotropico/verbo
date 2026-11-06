import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import { configureApplicationUpdates } from "../updates/service";
import { createUpdateController } from "../updates/controller";
import { registerUpdateIpc } from "./update-ipc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (key: string, handler: (...args: unknown[]) => unknown) => handlers.set(key, handler),
    removeHandler: (key: string) => handlers.delete(key),
  },
}));
afterEach(() => handlers.clear());
it("rejects foreign senders/frames and arbitrary update URLs or install paths", () => {
  const webContents = { mainFrame: {}, send: vi.fn() },
    window = { webContents, isDestroyed: () => false, once: vi.fn() };
  configureApplicationUpdates(createUpdateController({ version: "1.0.0", unavailableReason: "Fixture unavailable." }));
  registerUpdateIpc(window as unknown as Parameters<typeof registerUpdateIpc>[0]);
  const act = handlers.get(IPC_CHANNELS.updatesAction)!;
  expect(() => act({ sender: {}, senderFrame: webContents.mainFrame }, "check")).toThrow("Untrusted");
  expect(() => act({ sender: webContents, senderFrame: {} }, "check")).toThrow("Untrusted");
  expect(() =>
    act({ sender: webContents, senderFrame: webContents.mainFrame }, { action: "install", url: "https://invented.example/setup.exe" }),
  ).toThrow();
  expect(handlers.get(IPC_CHANNELS.updatesSnapshot)!({ sender: webContents, senderFrame: webContents.mainFrame })).toMatchObject({
    version: "1.0.0",
    canInstall: false,
  });
});

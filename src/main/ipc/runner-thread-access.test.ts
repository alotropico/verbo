import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-channels";
import type { VisualRunnerSession } from "../runner/session";

type Handler = (event: IpcMainInvokeEvent, input?: unknown) => unknown;
const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(), runner: undefined as VisualRunnerSession | undefined,
  owned: "", foreign: "", prompt: "",
  read: vi.fn(), append: vi.fn(), recover: vi.fn(), retry: vi.fn(), snapshot: vi.fn(),
  exchanges: vi.fn(), estimate: vi.fn(), fetch: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => "unused", getAppPath: () => "unused" }, clipboard: {}, dialog: {}, shell: {},
  ipcMain: { handle: (channel: string, handler: Handler) => state.handlers.set(channel, handler),
    removeHandler: (channel: string) => state.handlers.delete(channel), on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock("../runner/session", async (original) => ({
  ...await original<typeof import("../runner/session")>(), getVisualRunner: () => state.runner,
}));
vi.mock("../db/database", () => ({ getDatabase: () => ({ prepare: () => ({ get: () => undefined }) }) }));
vi.mock("../runtime/controller-service", () => ({ turnController: () => ({ recoverFinalizations: state.recover, retryFinalization: state.retry }) }));
vi.mock("../runtime/queue-service", () => ({ subscribeTurnQueue: () => () => {},
  turnDispatcher: () => ({ snapshot: state.snapshot, setOnPromoted: vi.fn(), reconcileBranches: vi.fn() }) }));
vi.mock("../runtime/model-exchange", () => ({ readModelExchangesAsync: state.exchanges }));
vi.mock("../runtime/context-estimate", () => ({ estimateContextMeters: state.estimate }));
vi.mock("../services/settings-store", async () => {
  const { DEFAULT_CHAT_SETTINGS } = await import("../../shared/config");
  return { loadSettings: () => DEFAULT_CHAT_SETTINGS, loadSettingsReportAsync: vi.fn(), saveSettingsAsync: vi.fn(), patchSettingsAsync: vi.fn() };
});
vi.mock("../services/conversations", () => ({
  initializeThread: vi.fn(), fetchThread: state.fetch, loadHistory: state.read, appendMessage: state.append,
  listThreads: () => [state.owned, state.foreign].map((remoteId) => ({ remoteId, title: remoteId, status: "regular" })),
  renameThread: vi.fn(), archiveThread: vi.fn(), unarchiveThread: vi.fn(), deleteThread: vi.fn(),
}));
vi.mock("./diagnostic-ipc", () => ({ registerDiagnosticIpc: vi.fn() }));
vi.mock("./window-ipc", () => ({ registerWindowIpc: vi.fn() }));
vi.mock("./voice-ipc", () => ({ registerVoiceIpc: vi.fn() }));
vi.mock("./web-ipc", () => ({ registerWebIpc: vi.fn() }));
vi.mock("./service-ipc", () => ({ registerServiceIpc: vi.fn() }));
vi.mock("./attachment-ipc", () => ({ registerAttachmentIpc: vi.fn() }));
import { createVisualRunnerSession } from "../runner/session";
import { registerVisualRunnerIpc } from "../runner/ipc";
import { registerIpc } from "./register-ipc";

let trusted: IpcMainInvokeEvent;
let productionHandlers: Map<string, Handler>;
beforeEach(async () => {
  vi.clearAllMocks(); state.handlers.clear(); state.foreign = randomUUID();
  state.runner = createVisualRunnerSession({ sessionId: randomUUID(), model: "fixture", platform: "win32",
    ensureModel: async () => {}, createThread: () => {}, busy: () => false, turnActive: () => false,
    cancel: () => false, modelCalls: () => 0, record: () => {} });
  const run = await state.runner.start("env-platform"); state.owned = run.threadId; state.prompt = run.prompt;
  const window = Object.assign(new EventEmitter(), { webContents: { mainFrame: {}, send: vi.fn() } });
  trusted = { sender: window.webContents, senderFrame: window.webContents.mainFrame } as unknown as IpcMainInvokeEvent;
  registerIpc(window as unknown as BrowserWindow);
  productionHandlers = new Map(state.handlers);
  registerVisualRunnerIpc(window as unknown as BrowserWindow, state.runner);
});

const requests: { channel: string; payload: (id: string) => unknown; effect: () => ReturnType<typeof vi.fn> }[] = [
  { channel: IPC_CHANNELS.threadsFetch, payload: (id) => id, effect: () => state.fetch },
  { channel: IPC_CHANNELS.messagesLoad, payload: (id) => id, effect: () => state.read },
  { channel: IPC_CHANNELS.messagesAppend, payload: (id) => ({ threadId: id,
    message: { id: randomUUID(), role: "user", content: [{ type: "text", text: state.prompt }] } }), effect: () => state.append },
  { channel: IPC_CHANNELS.modelExchanges, payload: (id) => ({ threadId: id, messageId: "reply" }), effect: () => state.exchanges },
  { channel: IPC_CHANNELS.contextEstimate, payload: (id) => ({ threadId: id }), effect: () => state.estimate },
  { channel: IPC_CHANNELS.queueList, payload: (id) => ({ threadId: id }), effect: () => state.snapshot },
  { channel: IPC_CHANNELS.turnRetrySaving, payload: (id) => ({ threadId: id, turnId: randomUUID(), assistantMessageId: "reply" }), effect: () => state.retry },
];

describe("runner ownership through normal production IPC registrations", () => {
  it.each(requests)("blocks foreign threads and untrusted frames before $channel reaches its owner", ({ channel, payload, effect }) => {
    const handler = state.handlers.get(channel)!;
    expect(() => handler(trusted, payload(state.foreign))).toThrow(/not owned/);
    expect(() => handler({ ...trusted, senderFrame: {} } as IpcMainInvokeEvent, payload(state.owned))).toThrow(/Untrusted/);
    expect(() => handler({ ...trusted, sender: {} } as IpcMainInvokeEvent, payload(state.owned))).toThrow(/Untrusted/);
    expect(effect()).not.toHaveBeenCalled();
    expect(state.recover).not.toHaveBeenCalled();
    expect(() => handler(trusted, payload(state.owned))).not.toThrow();
    expect(effect()).toHaveBeenCalledTimes(1);
  });
  it.each([IPC_CHANNELS.miniatureRead, IPC_CHANNELS.miniatureGenerate])("limits %s to trusted, owned chats", (channel) => {
    expect(() => state.handlers.get(channel)!(trusted, state.owned)).toThrow(/unavailable/);
    const handler = productionHandlers.get(channel)!;
    expect(() => handler(trusted, state.foreign)).toThrow(/not owned/);
    expect(() => handler({ ...trusted, senderFrame: {} } as IpcMainInvokeEvent, state.owned)).toThrow(/Untrusted/);
    expect(() => handler(trusted, { threadId: state.owned, title: "override" })).toThrow();
  });
  it("rejects foreign live snapshots and unscoped context requests", () => {
    expect(() => state.handlers.get(IPC_CHANNELS.turnSnapshot)!(trusted, state.foreign)).toThrow(/not owned/);
    expect(state.handlers.get(IPC_CHANNELS.turnSnapshot)!(trusted, state.owned)).toBeNull();
    expect(() => state.handlers.get(IPC_CHANNELS.contextEstimate)!(trusted, {})).toThrow(/not owned/);
    expect(state.estimate).not.toHaveBeenCalled();
  });
  it("restricts chat metadata to trusted, owned threads", () => {
    const metadata = productionHandlers.get(IPC_CHANNELS.chatMetadata)!;
    expect(() => metadata(trusted, state.foreign)).toThrow(/not owned/);
    expect(() => metadata({ ...trusted, senderFrame: {} } as IpcMainInvokeEvent, state.owned)).toThrow(/Untrusted/);
    expect(() => state.handlers.get(IPC_CHANNELS.chatMetadata)!(trusted, state.owned)).toThrow(/unavailable.*runner/);
  });
  it("keeps aggregate chat stats out of the runner and validates the date range", () => {
    expect(() => state.handlers.get(IPC_CHANNELS.chatStats)!(trusted, 7)).toThrow(/unavailable.*runner/);
    const stats = productionHandlers.get(IPC_CHANNELS.chatStats)!;
    expect(() => stats(trusted, 7)).toThrow(/unavailable.*runner/);
    state.runner = undefined;
    expect(() => stats({ ...trusted, senderFrame: {} } as IpcMainInvokeEvent, 7)).toThrow(/Untrusted/);
    expect(() => stats(trusted, 2000)).toThrow(/Invalid stats range/);
  });
  it("lists only session-owned chats and preserves ordinary application access", () => {
    const list = state.handlers.get(IPC_CHANNELS.threadsList)!;
    expect(list(trusted)).toEqual({ threads: [{ remoteId: state.owned, title: state.owned, status: "regular" }] });
    state.runner = undefined;
    expect((list(trusted) as { threads: unknown[] }).threads).toHaveLength(2);
    expect(() => state.handlers.get(IPC_CHANNELS.messagesLoad)!(trusted, state.foreign)).not.toThrow();
    expect(state.read).toHaveBeenCalledWith(state.foreign);
  });
});

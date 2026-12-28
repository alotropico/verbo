import { projectPreferencesSchema } from "../../shared/application-registration";
import { describeProject } from "../files/project-description";
import { readProjectDescriptions, saveProjectDescription } from "../services/project-descriptions";
import { app, clipboard, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { inferenceRoles, type ChatSettings } from "../../shared/config";
import { z } from "zod";
import { approvalDecisionSchema, approvalReviewSchema } from "../../shared/action-contract";
import { agsHostAddSchema } from "../../shared/ags";
import { commandReceiptRequestSchema } from "../../shared/command-receipts";
import { commandPathSchema } from "../../shared/commands";
import { fileUiQuerySchema } from "../../shared/file-query";
import { fileSurfaceSchema } from "../../shared/file-surface";
import { displayFinalPath, scopeCommitSchema, splitScopeAliases } from "../../shared/files";
import { parseLocalCommand, routeUtterance } from "../../shared/local-commands";
import {
  contextEstimateSchema,
  memoryAddArgsSchema,
  memoryBrowserSchema,
  memoryCommandSchema,
  memoryRemoveArgsSchema,
  memoryUpdateArgsSchema,
} from "../../shared/memory";
import { projectAddSchema, projectWriteSetSchema, registeredRootRemoveSchema } from "../../shared/projects";
import {
  chatSettingsSchema,
  generateTitleSchema,
  IPC_CHANNELS,
  messageAppendSchema,
  threadIdSchema,
  titleSchema,
  welcomeLineSchema,
} from "../../shared/storage-ipc";
import { registryForDatabase } from "../capabilities/catalog";
import { settingsClient } from "../alo/settings";
import { aloDataAsync } from "../alo/data-client";
import type { FileScopeRecord } from "../../shared/files";
import { buildActionsOverview } from "../capabilities/overview";
import { recordActionAudit } from "../db/action-audit";
import { clearAgsCheck, saveAgsCheck } from "../db/ags-check";
import { readCommandReceipt } from "../db/command-receipts";
import { readChatMetadata, saveTokenUsage } from "../db/token-usage";
import { readChatStats } from "../services/chat-stats";
import { STATS_RANGES } from "../../shared/chat-stats";
import { getDatabase } from "../db/database";
import { createMemoryStore } from "../db/memory";
import { createRootStore } from "../db/registered-roots";
import { createScopeStore, type ScopeAddition } from "../db/scopes";
import { DEFAULT_SCOPE_ALIAS, ensureProposedDefaultDirectory } from "../files/default-scope";
import { performFileSurface } from "../files/file-surface";
import { analyzeFolder, applyImportedProjectPreferences, importFolderProjects, updateFolderSettings } from "../files/folder-import";
import { decideOperation, reviewOperation } from "../files/mutation-plan";
import { operationSession } from "../files/mutation-ports";
import { aliasFromFolderName, isProtectedLocation } from "../files/path-policy";
import { setProjectWriteAccess } from "../files/project-access";
import { consumePick, rememberPick } from "../files/picked-folders";
import { routingInventoryForDatabase } from "../files/routing-inventory";
import { describeExistingPath } from "../files/windows-containment";
import { resolveApproval } from "../runtime/approval-wait";
import { estimateContextMeters } from "../runtime/context-estimate";
import { turnController } from "../runtime/controller-service";
import { executeLocalCommand } from "../runtime/local-command";
import { executeMemorySettingsAction, readMemorySettings } from "../runtime/memory-settings";
import { refreshModelVision } from "../runtime/model-vision";
import { inferenceMeasurements } from "../runtime/prompt-eval";
import { readModelExchangesAsync } from "../runtime/model-exchange";
import { registerDiagnosticIpc } from "./diagnostic-ipc";
import { getVisualRunner } from "../runner/session";
import { assertRunnerThread } from "../runner/access";
import { turnDispatcher } from "../runtime/queue-service";
import { createThreadMiniatures } from "../services/thread-miniatures";
import { liveTurnForThread, liveTurnIds, subscribeTurnEvents } from "../runtime/turn-session";
import {
  appendMessage,
  archiveThread,
  deleteThread,
  fetchThread,
  initializeThread,
  listThreads,
  sentHistory,
  loadHistory,
  renameThread,
  unarchiveThread,
} from "../services/conversations";
import { fetchOllamaStatus, modelGpuPercent, preloadDecisionModel } from "../services/ollama";
import { loadSettings, loadSettingsReportAsync, saveSettingsAsync, patchSettingsAsync } from "../services/settings-store";
import { generateInitialThreadTitle } from "../services/thread-title";
import { generateWelcomeLine } from "../services/welcome-line";
import { discoverApplications } from "../software/application-discovery";
import { registerAttachmentIpc } from "./attachment-ipc";
import { registerAssistantStreamIpc } from "./chat-stream";
import { registerQueueIpc } from "./queue-ipc";
import { registerServiceIpc } from "./service-ipc";
import { registerVoiceIpc } from "./voice-ipc";
import { registerWebIpc } from "./web-ipc";
import { registerWindowIpc } from "./window-ipc";
import { registerUpdateIpc } from "./update-ipc";

function assertTrustedWindow(event: IpcMainInvokeEvent, mainWindow: BrowserWindow): void {
  if (event.sender !== mainWindow.webContents) {
    throw new Error("Untrusted IPC sender");
  }
  if (event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error("Untrusted IPC frame");
  }
}

export function registerIpc(mainWindow: BrowserWindow): void {
  registerDiagnosticIpc(mainWindow);
  ipcMain.handle(IPC_CHANNELS.modelExchanges, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const identity = z
      .object({ threadId: threadIdSchema, messageId: z.string().min(1).max(128) })
      .strict()
      .parse(payload);
    assertRunnerThread(identity.threadId);
    return readModelExchangesAsync(getDatabase(), identity);
  });
  registerWindowIpc(mainWindow);
  registerQueueIpc(mainWindow);
  registerVoiceIpc(mainWindow);
  registerWebIpc(mainWindow);
  registerUpdateIpc(mainWindow);
  registerServiceIpc(mainWindow);
  registerAttachmentIpc(mainWindow);
  registerAssistantStreamIpc(mainWindow);

  const miniatures = createThreadMiniatures(getDatabase(), (id) => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send(IPC_CHANNELS.miniatureChanged, id);
  });
  function applyImageSettings(settings: ChatSettings): ChatSettings {
    miniatures.setAutomaticEnabled(settings.generateChatImages !== false);
    return settings;
  }
  applyImageSettings(loadSettings());
  const unsubscribe = subscribeTurnEvents((_turnId, event) => {
    if (event.type === "finalization" && event.state === "saved" && !getVisualRunner()) miniatures.generateInitial(event.threadId);
  });
  mainWindow.once("closed", () => {
    unsubscribe();
    miniatures.dispose();
    ipcMain.removeHandler(IPC_CHANNELS.miniatureRead);
    ipcMain.removeHandler(IPC_CHANNELS.miniatureGenerate);
  });

  ipcMain.handle(IPC_CHANNELS.miniatureRead, (event, remoteId: unknown, size: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    assertRunnerThread(id);
    return miniatures.read(id, z.enum(["thumbnail", "original"]).optional().parse(size));
  });
  ipcMain.handle(IPC_CHANNELS.miniatureGenerate, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    assertRunnerThread(id);
    return miniatures.regenerate(id);
  });

  ipcMain.handle(IPC_CHANNELS.chatMetadata, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    assertRunnerThread(id);
    return readChatMetadata(getDatabase(), id);
  });

  ipcMain.handle(IPC_CHANNELS.chatStats, (event, range: unknown) => {
    assertTrustedWindow(event, mainWindow);
    if (getVisualRunner()) throw new Error("Chat stats are unavailable in the visual runner.");
    const days = STATS_RANGES.find((value) => value === range);
    if (!days) throw new Error("Invalid stats range.");
    return readChatStats(getDatabase(), days);
  });

  ipcMain.handle(IPC_CHANNELS.threadsList, (event) => {
    assertTrustedWindow(event, mainWindow);
    const runner = getVisualRunner();
    return { threads: listThreads().filter((thread) => !runner || runner.ownsThread(thread.remoteId)) };
  });

  ipcMain.handle(IPC_CHANNELS.threadsInitialize, (event, localId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(localId);
    return initializeThread(id);
  });

  ipcMain.handle(IPC_CHANNELS.threadsRename, (event, remoteId: unknown, title: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    assertRunnerThread(id);
    const parsedTitle = titleSchema.parse(title);
    renameThread(id, parsedTitle);
    miniatures.titleSaved(id, parsedTitle);
  });

  ipcMain.handle(IPC_CHANNELS.threadsArchive, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    archiveThread(threadIdSchema.parse(remoteId));
  });

  ipcMain.handle(IPC_CHANNELS.threadsUnarchive, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    unarchiveThread(threadIdSchema.parse(remoteId));
  });

  ipcMain.handle(IPC_CHANNELS.threadsDelete, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    deleteThread(id);
    miniatures.forget(id);
  });

  ipcMain.handle(IPC_CHANNELS.threadsFetch, (event, remoteId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(remoteId);
    assertRunnerThread(id);
    return fetchThread(id);
  });

  ipcMain.handle(IPC_CHANNELS.threadsGenerateTitle, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = generateTitleSchema.parse(payload);
    assertRunnerThread(data.threadId);
    const before = fetchThread(data.threadId).title;
    const settings = loadSettings();
    const title = titleSchema.parse(await generateInitialThreadTitle(data.threadId, data.messages, settings, (usage) => {
      saveTokenUsage(getDatabase(), { id: randomUUID(), threadId: data.threadId, model: settings.model, usage });
    }));
    const current = fetchThread(data.threadId);
    if (current.title !== before) return current.title ?? title;
    // The runtime shows the streamed title immediately and calls rename only to
    // settle a race. The generated title has to be stored here to survive reload.
    renameThread(data.threadId, title);
    miniatures.titleSaved(data.threadId, title);
    return title;
  });

  ipcMain.handle(IPC_CHANNELS.sentHistory, (event) => {
    assertTrustedWindow(event, mainWindow);
    return getVisualRunner() ? [] : sentHistory();
  });

  ipcMain.handle(IPC_CHANNELS.messagesLoad, (event, threadId: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const id = threadIdSchema.parse(threadId);
    assertRunnerThread(id);
    turnController().recoverFinalizations();
    return loadHistory(id);
  });

  ipcMain.handle(IPC_CHANNELS.messagesAppend, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = messageAppendSchema.parse(payload);
    assertRunnerThread(data.threadId);
    getVisualRunner()?.authorizeUserMessage(data.threadId, data.message);
    if (
      typeof data.message === "object" &&
      data.message !== null &&
      "role" in data.message &&
      data.message.role === "assistant" &&
      "id" in data.message
    ) {
      const live = liveTurnForThread(data.threadId);
      const managed = getDatabase()
        .prepare("SELECT 1 FROM turn_events WHERE thread_id=? AND message_id=? LIMIT 1")
        .get(data.threadId, String(data.message.id));
      if (managed || live?.assistantMessageId === data.message.id) return;
    }
    appendMessage(data.threadId, data.parentId, data.message);
    turnDispatcher().reconcileBranches();
  });

  ipcMain.handle(IPC_CHANNELS.ollamaWelcomeLine, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = welcomeLineSchema.parse(payload);
    const settings = loadSettings();
    if (liveTurnIds().length) return "";
    // A welcome request can be cancelled when a chat starts. Keep a cold load
    // separate so the foreground request can reuse it instead of loading twice.
    if ((await modelGpuPercent(settings.model)) === "idle" && !liveTurnIds().length)
      await preloadDecisionModel(settings).catch(() => undefined);
    return liveTurnIds().length ? "" : generateWelcomeLine(data, settings);
  });

  ipcMain.handle(IPC_CHANNELS.ollamaStatus, async (event) => {
    assertTrustedWindow(event, mainWindow);
    const { settings } = await loadSettingsReportAsync();
    const [status, gpuPercent] = await Promise.all([fetchOllamaStatus(), modelGpuPercent(settings.model)]);
    if (!status.ok) return status;
    const hasModel = status.models.includes(settings.model);
    return {
      ...status,
      configuredModel: settings.model,
      modelInstalled: hasModel,
      gpuPercent,
    };
  });

  ipcMain.handle(IPC_CHANNELS.settingsGet, (event) => {
    assertTrustedWindow(event, mainWindow);
    return loadSettingsReportAsync();
  });

  ipcMain.handle(IPC_CHANNELS.settingsSet, (event, settings: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return saveSettingsAsync(chatSettingsSchema.parse(settings)).then(applyImageSettings);
  });
  ipcMain.handle(IPC_CHANNELS.settingsPatch, (event, input: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const patch = chatSettingsSchema.partial().strict().parse(input);
    return patchSettingsAsync(patch).then(applyImageSettings);
  });

  ipcMain.handle(IPC_CHANNELS.memoryList, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const query = memoryBrowserSchema.parse(payload ?? {});
    return readMemorySettings(query);
  });

  ipcMain.handle(IPC_CHANNELS.memoryAdd, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = memoryAddArgsSchema.parse(payload);
    return executeMemorySettingsAction(getDatabase(), "memory.add", data);
  });

  ipcMain.handle(IPC_CHANNELS.memoryUpdate, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = memoryUpdateArgsSchema.parse(payload);
    return executeMemorySettingsAction(getDatabase(), "memory.update", data);
  });

  ipcMain.handle(IPC_CHANNELS.memoryRemove, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = memoryRemoveArgsSchema.parse(payload);
    return executeMemorySettingsAction(getDatabase(), "memory.remove", data);
  });

  ipcMain.handle(IPC_CHANNELS.commandsRun, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = memoryCommandSchema.parse(payload);
    const database = getDatabase();
    const parsed = parseLocalCommand(data.text);
    if (!(routeUtterance(data.text, data.source).kind === "new-chat" || (parsed.handled && parsed.name === "memories"))) {
      if (!data.threadId)
        return {
          status: "error",
          summary: "That command needs an open conversation.",
        };
      const threadId = data.threadId;
      const head = loadHistory(threadId).headId;
      const queued = turnDispatcher().enqueue({
        threadId,
        text: data.text,
        source: data.source ?? "typed",
        branchAnchor: head,
      });
      if (!queued.ok) return { status: "error", summary: queued.summary };
      if (queued.start) {
        const turnId = randomUUID();
        const send = (chatEvent?: import("../../shared/chat-ipc").ChatEvent): void => {
          if (!mainWindow.isDestroyed())
            mainWindow.webContents.send(IPC_CHANNELS.turnStarted, {
              turnId,
              threadId,
              queueItemId: queued.item.id,
              text: data.text,
              attachmentRefs: [],
              ...(chatEvent ? { event: chatEvent } : {}),
            });
        };
        send();
        turnController().admitTurn(
          {
            turnId,
            threadId,
            userMessageId: queued.item.id,
            assistantMessageId: randomUUID(),
            queueItemId: queued.item.id,
            source: data.source ?? "typed",
            admission: "immediate",
            text: data.text,
            ...(head ? { branchAnchor: head } : {}),
            attachmentIds: [],
            userSentAt: queued.item.createdAt,
          },
          send,
        );
      }
      return { status: "success", summary: "Command queued." };
    }
    return executeLocalCommand({
      text: data.text,
      ...(data.threadId ? { threadId: data.threadId } : {}),
      ...(data.source ? { source: data.source } : {}),
      store: createMemoryStore(database),
      registry: registryForDatabase(database),
    });
  });

  ipcMain.handle(IPC_CHANNELS.commandsReceipt, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = commandReceiptRequestSchema.parse(payload);
    return readCommandReceipt(getDatabase(), data.receiptId, data.threadId, data.offset);
  });
  ipcMain.handle(IPC_CHANNELS.commandsSettings, (event) => {
    assertTrustedWindow(event, mainWindow);
    return settingsClient.commands();
  });
  ipcMain.handle(IPC_CHANNELS.entitiesSettings, async (event, input: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const module = z.enum(["projects", "software"]).optional().parse(input);
    const settings = await settingsClient.entities(module);
    if (module === "software") return settings;
    const descriptions = await readProjectDescriptions(join(app.getPath("userData"), "project-descriptions.json"));
    return { ...settings, projects: settings.projects.map((project) => ({ ...project, description: descriptions[project.id] ?? "" })) };
  });
  ipcMain.handle(IPC_CHANNELS.applicationsSave, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return settingsClient.save("settings.applications.save", payload);
  });
  ipcMain.handle(IPC_CHANNELS.projectsPreferencesSave, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const { description, ...preferences } = projectPreferencesSchema.parse(payload);
    const saved = await settingsClient.save("settings.project-preferences.save", preferences);
    if (saved.ok && description !== undefined)
      await saveProjectDescription(join(app.getPath("userData"), "project-descriptions.json"), preferences.id, description);
    return saved;
  });
  ipcMain.handle(IPC_CHANNELS.applicationsRemove, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = registeredRootRemoveSchema.parse(payload);
    return settingsClient.save("settings.applications.remove", { id: data.id });
  });
  ipcMain.handle(IPC_CHANNELS.applicationsDiscover, (event) => {
    assertTrustedWindow(event, mainWindow);
    return discoverApplications();
  });
  ipcMain.handle(IPC_CHANNELS.projectImportSave, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return settingsClient.save("settings.project-import.save", payload);
  });
  ipcMain.handle(IPC_CHANNELS.commandsSave, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return settingsClient.save("settings.save", payload);
  });
  ipcMain.handle(IPC_CHANNELS.commandsReset, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = z.object({ nodeId: commandPathSchema }).strict().parse(payload);
    await settingsClient.reset(data.nodeId);
  });

  ipcMain.handle(IPC_CHANNELS.contextEstimate, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = contextEstimateSchema.parse(payload ?? {});
    assertRunnerThread(data.threadId);
    const settings = loadSettings();
    return estimateContextMeters({
      database: getDatabase(),
      audience: data.audience,
      ...(data.threadId ? { threadId: data.threadId } : {}),
      numCtx: inferenceRoles(settings)[data.audience ?? "conversational"]?.numCtx ?? settings.numCtx,
      lastInference: inferenceMeasurements.latest(data.threadId, data.audience ?? "conversational"),
    });
  });

  ipcMain.handle(IPC_CHANNELS.filesQuery, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = fileUiQuerySchema.parse(payload);
    if (data.actionId === "files.inspect_image") {
      await refreshModelVision(loadSettings().model);
    }
    return registryForDatabase(getDatabase()).invoke(data.actionId, data.args, {
      actor: "ui",
      threadId: data.threadId,
    });
  });

  ipcMain.handle(IPC_CHANNELS.filesSurface, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = fileSurfaceSchema.parse(payload);
    const store = createScopeStore(getDatabase());
    return performFileSurface({
      reference: data.path,
      intent: data.intent,
      scopes: store.list(),
      grants: store.activeGrants(),
      openPath: (absolute) => shell.openPath(absolute),
      showItemInFolder: (absolute) => {
        shell.showItemInFolder(absolute);
      },
      writeClipboard: (text) => {
        clipboard.writeText(text);
      },
    });
  });

  ipcMain.handle(IPC_CHANNELS.filesList, async (event) => {
    assertTrustedWindow(event, mainWindow);
    const { scopes } = await aloDataAsync<{ scopes: FileScopeRecord[] }>("settings.scopes.read");
    const path = join(app.getAppPath(), ".tmp");
    return {
      scopes,
      proposal: {
        alias: DEFAULT_SCOPE_ALIAS,
        path,
        saved: scopes.some((scope) => scope.aliases.includes(DEFAULT_SCOPE_ALIAS) || scope.path.toLowerCase() === path.toLowerCase()),
      },
    };
  });

  ipcMain.handle(IPC_CHANNELS.filesPick, async (event) => {
    assertTrustedWindow(event, mainWindow);
    const chosen = await dialog.showOpenDialog(mainWindow, {
      title: "Choose a folder Verbo may use",
      properties: ["openDirectory"],
    });
    const selected = chosen.filePaths[0];
    if (chosen.canceled || !selected) {
      return {
        ok: false as const,
        code: "cancelled",
        summary: "No folder selected.",
      };
    }
    const described = describeExistingPath(selected);
    if (!described.ok || !described.directory) {
      return {
        ok: false as const,
        code: described.ok ? "not_directory" : described.code,
        summary: "Choose a folder.",
      };
    }
    if (isProtectedLocation(described.finalPath)) {
      return {
        ok: false as const,
        code: "protected",
        summary: "That location is protected.",
      };
    }
    const path = displayFinalPath(described.finalPath);
    return {
      ok: true as const,
      pickId: rememberPick(path),
      path,
      suggestedAlias: aliasFromFolderName(path),
      kind: analyzeFolder(path).kind,
    };
  });

  ipcMain.handle(IPC_CHANNELS.filesCommit, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = scopeCommitSchema.parse(payload);
    const store = createScopeStore(getDatabase());
    const previous = new Map(store.list().map((scope) => [scope.id, scope.kind ?? "none"]));
    const additions: ScopeAddition[] = [];
    for (const pick of data.picks) {
      const path = consumePick(pick.pickId);
      if (!path) {
        return {
          ok: false as const,
          code: "pick_expired",
          summary: "Choose the folder again.",
        };
      }
      additions.push({
        alias: pick.alias,
        path,
        read: pick.read,
        write: pick.write,
        defaultSave: pick.defaultSave,
        kind: pick.kind ?? analyzeFolder(path).kind,
      });
    }
    const removed = new Set(data.removeIds);
    const aliases = new Set(
      store
        .list()
        .filter((scope) => !removed.has(scope.id))
        .flatMap((scope) => {
          const update = data.updates.find((item) => item.id === scope.id);
          return splitScopeAliases(update?.alias ?? scope.aliases.join(", "));
        }),
    );
    if (
      data.acceptDefault &&
      !aliases.has(DEFAULT_SCOPE_ALIAS) &&
      !additions.some((item) => splitScopeAliases(item.alias).includes(DEFAULT_SCOPE_ALIAS))
    ) {
      additions.push({
        alias: DEFAULT_SCOPE_ALIAS,
        path: ensureProposedDefaultDirectory(app.getAppPath()),
        read: true,
        write: true,
        defaultSave: true,
      });
    }
    const result = store.apply({
      removeIds: data.removeIds,
      updates: data.updates,
      additions,
    });
    if (!result.ok) return result;
    let imported = 0;
    const warnings: string[] = [];
    for (const scope of result.scopes) {
      if (scope.kind !== "projects" || previous.get(scope.id) === "projects") continue;
      const discovery = importFolderProjects(getDatabase(), scope.path);
      imported += discovery.imported;
      warnings.push(...discovery.warnings);
    }
    return {
      ...result,
      summary: `${result.summary}${imported ? ` Imported ${imported} projects.` : ""}${warnings.length ? ` ${[...new Set(warnings)].join(" ")}` : ""}`,
    };
  });
  ipcMain.handle(IPC_CHANNELS.filesUpdate, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return updateFolderSettings(getDatabase(), payload);
  });
  ipcMain.handle(IPC_CHANNELS.filesRoutingRefresh, (event) => {
    assertTrustedWindow(event, mainWindow);
    return routingInventoryForDatabase(getDatabase()).refresh();
  });

  ipcMain.handle(IPC_CHANNELS.operationsReview, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = approvalReviewSchema.parse(payload);
    const database = getDatabase();
    return reviewOperation({
      database,
      scopes: createScopeStore(database),
      operationId: data.operationId,
      threadId: data.threadId,
      sessionId: operationSession(),
    });
  });

  ipcMain.handle(IPC_CHANNELS.operationsConfirm, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = approvalDecisionSchema.parse(payload);
    const database = getDatabase();
    const scopes = createScopeStore(database);
    const review = await reviewOperation({
      database,
      scopes,
      operationId: data.operationId,
      threadId: data.threadId,
      sessionId: operationSession(),
    });
    if (!review.ok) return review;
    if (review.status !== "pending") {
      return {
        ok: false,
        code: "replayed",
        summary: "That operation is no longer waiting.",
      };
    }
    const decision = await decideOperation({
      database,
      scopes,
      operationId: data.operationId,
      threadId: data.threadId,
      sessionId: operationSession(),
      decision: data.decision,
    });
    if (decision.operationId && !resolveApproval(decision.operationId, decision))
      turnController().settleRecoveredApproval(decision.operationId, data.threadId, decision);
    return decision;
  });

  ipcMain.handle(IPC_CHANNELS.actionsOverview, (event, input: unknown) => {
    assertTrustedWindow(event, mainWindow);
    return buildActionsOverview(getDatabase(), z.enum(["history", "ags"]).optional().parse(input));
  });

  ipcMain.handle(IPC_CHANNELS.projectsDescribe, async (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const { id } = registeredRootRemoveSchema.parse(payload);
    const { projects } = await settingsClient.entities("projects");
    const project = projects.find((item) => item.id === id);
    if (!project) throw new Error("Project is no longer registered.");
    return { description: await describeProject(project.path) };
  });

  ipcMain.handle(IPC_CHANNELS.projectsAdd, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = projectAddSchema.parse(payload);
    const path = consumePick(data.pickId);
    if (!path) {
      return {
        ok: false as const,
        code: "pick_expired",
        summary: "Choose the folder again.",
      };
    }
    const database = getDatabase();
    const saved = createRootStore(database, "registered_projects", "project").add(data.alias, path);
    if (saved.ok) {
      const access = setProjectWriteAccess(saved.root, createScopeStore(database), true);
      if (!access.ok) {
        createRootStore(database, "registered_projects", "project").remove(saved.root.id);
        return access;
      }
      applyImportedProjectPreferences(database, saved.root.id);
      recordActionAudit(database, {
        actor: "ui",
        actionId: "projects.register",
        request: saved.root.alias,
        summary: `${saved.summary} Write access enabled.`,
        status: "success",
      });
      return { ...saved, summary: `${saved.summary} Write access enabled.` };
    }
    return saved;
  });

  ipcMain.handle(IPC_CHANNELS.projectsWriteSet, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = projectWriteSetSchema.parse(payload);
    const database = getDatabase();
    const projects = createRootStore(database, "registered_projects", "project").list();
    const targets = data.id === "all" ? projects : projects.filter((project) => project.id === data.id);
    if (targets.length === 0)
      return {
        ok: false as const,
        code: "missing",
        summary: "No matching registered project.",
      };
    const store = createScopeStore(database);
    const failures: string[] = [];
    let changed = 0;
    for (const project of targets) {
      const result = setProjectWriteAccess(project, store, data.write);
      if (!result.ok) {
        failures.push(`${project.alias}: ${result.summary}`);
        continue;
      }
      changed++;
      recordActionAudit(database, {
        actor: "ui",
        actionId: "projects.write.set",
        request: project.alias,
        summary: `${data.write ? "Enabled" : "Disabled"} write access.`,
        status: "success",
      });
    }
    const summary = `${data.write ? "Enabled" : "Disabled"} write access for ${changed} project${changed === 1 ? "" : "s"}.${failures.length ? ` Failed: ${failures.join(" ")}` : ""}`;
    return failures.length ? { ok: false as const, code: "partial", summary } : { ok: true as const, summary };
  });

  ipcMain.handle(IPC_CHANNELS.projectsRemove, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = registeredRootRemoveSchema.parse(payload);
    const database = getDatabase();
    const removed = createRootStore(database, "registered_projects", "project").remove(data.id);
    if (removed.ok) {
      recordActionAudit(database, {
        actor: "ui",
        actionId: "projects.remove",
        request: data.id,
        summary: removed.summary,
        status: "success",
      });
    }
    return removed;
  });

  ipcMain.handle(IPC_CHANNELS.agsHostAdd, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = agsHostAddSchema.parse(payload);
    const path = consumePick(data.pickId);
    if (!path) {
      return {
        ok: false as const,
        code: "pick_expired",
        summary: "Choose the folder again.",
      };
    }
    const database = getDatabase();
    const saved = createRootStore(database, "ags_hosts", "AGS host").add(data.alias, path);
    if (saved.ok) {
      recordActionAudit(database, {
        actor: "ui",
        actionId: "ags.register",
        request: saved.root.alias,
        summary: saved.summary,
        status: "success",
      });
    }
    return saved;
  });

  ipcMain.handle(IPC_CHANNELS.agsHostRemove, (event, payload: unknown) => {
    assertTrustedWindow(event, mainWindow);
    const data = registeredRootRemoveSchema.parse(payload);
    const database = getDatabase();
    const removed = createRootStore(database, "ags_hosts", "AGS host").remove(data.id);
    if (removed.ok) {
      recordActionAudit(database, {
        actor: "ui",
        actionId: "ags.remove",
        request: data.id,
        summary: removed.summary,
        status: "success",
      });
    }
    return removed;
  });

  ipcMain.handle(IPC_CHANNELS.agsCheckChoose, async (event) => {
    assertTrustedWindow(event, mainWindow);
    const chosen = await dialog.showOpenDialog(mainWindow, {
      title: "Choose the ags executable",
      properties: ["openFile"],
      filters: [{ name: "ags", extensions: ["exe", "cmd"] }],
    });
    const selected = chosen.filePaths[0];
    if (chosen.canceled || !selected) {
      return {
        ok: false as const,
        code: "cancelled",
        summary: "No ags executable selected.",
      };
    }
    const database = getDatabase();
    const saved = saveAgsCheck(database, selected);
    if (saved.ok) {
      recordActionAudit(database, {
        actor: "ui",
        actionId: "ags.check.configure",
        request: "allowlisted executable",
        summary: "Configured the fixed ags check command.",
        status: "success",
      });
    }
    return saved;
  });

  ipcMain.handle(IPC_CHANNELS.agsCheckClear, (event) => {
    assertTrustedWindow(event, mainWindow);
    const database = getDatabase();
    clearAgsCheck(database);
    recordActionAudit(database, {
      actor: "ui",
      actionId: "ags.check.configure",
      request: "clear",
      summary: "Cleared the ags check command.",
      status: "success",
    });
    return { ok: true as const, summary: "Cleared the ags check command." };
  });
}

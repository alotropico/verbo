import { configureRolePrompts } from "./agents/role-prompts";
import { readRolePrompts } from "./services/settings-store";
import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import { app, BrowserWindow, dialog, nativeTheme, session, shell } from "electron";
import { join } from "path";
import { mkdirSync } from "node:fs";
import { hiddenTestPaths, type HiddenTestPaths } from "./hidden-test";
import { resolvePublicUrl } from "../shared/public-network";
import { closeDatabase, getDatabase } from "./db/database";
import { startDiagnosticMaintenance } from "./runtime/diagnostic-maintenance";
import { createAssetStore } from "./files/asset-store";
import { registerIpc } from "./ipc/register-ipc";
import { registerReplyNotifications } from "./reply-notifications";
import { turnDispatcher } from "./runtime/queue-service";
import { serviceManager } from "./services/service-host";
import { voiceBridge } from "./voice/client";
import { allowsMicrophoneCheck, allowsMicrophoneRequest } from "./voice/microphone";
import { loadWindowState, rememberWindowState } from "./window-state";
import { resetWebClient } from "./web/client";
import { visualRunnerPaths, type VisualRunnerPaths } from "./runner/paths";
import { bootstrapVisualRunner } from "./runner/bootstrap";
import { getVisualRunner } from "./runner/session";
import { createProjectProcessOwner } from "./platform/project-process-owner";
import { configureProcessOwner } from "./alo/process-owner-binding";
import { registerVisualRunnerIpc } from "./runner/ipc";
import { startApplicationUpdates } from "./updates/bootstrap";
import { configureApplicationUpdates } from "./updates/service";
import { createUpdateController } from "./updates/controller";
import { createUpdateShutdown } from "./updates/shutdown";
import { applicationExitGate } from "./runtime/application-exit";
import { liveTurnIds } from "./runtime/turn-session";

let hiddenTest: HiddenTestPaths | undefined;
let visibleRunner: VisualRunnerPaths | undefined;
try {
  visibleRunner = visualRunnerPaths({ env: process.env, packaged: app.isPackaged, workspace: app.getAppPath() });
  hiddenTest = hiddenTestPaths(process.env, app.isPackaged);
  const isolated = visibleRunner ?? hiddenTest;
  if (isolated) {
    for (const path of [isolated.userData, isolated.sessionData]) mkdirSync(path, { recursive: true });
    app.setPath("userData", isolated.userData);
    app.setPath("sessionData", isolated.sessionData);
  }
  if (!app.requestSingleInstanceLock()) app.exit(1);
} catch (error) {
  console.error("Hidden acceptance launch rejected:", error);
  app.exit(1);
}

configureRolePrompts(readRolePrompts);
nativeTheme.themeSource = "dark";

let mainWindow: BrowserWindow | null = null;
app.on("second-instance", () => {
  if (hiddenTest) return;
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
});
let stopDiagnosticMaintenance = (): void => {};
let shutdownServices = async (): Promise<void> => {};
let quitting = false;
let projectProcesses: ReturnType<typeof createProjectProcessOwner> | undefined;
let processShutdown: Promise<void> | undefined;
let processShutdownComplete = false;
let stopUpdates = (): void => {};
configureProcessOwner(() => {
  applicationExitGate.assertOpen();
  projectProcesses ??= createProjectProcessOwner({ directory: app.getPath("userData") });
  return projectProcesses.binding();
});

app.on("will-quit", () => {
  resetWebClient();
  void shutdownServices().catch((error: unknown) => {
    console.warn("Background service shutdown failed:", error instanceof Error ? error.message : "Unknown shutdown error");
  });
});

function createWindow(): void {
  const windowStatePath = join(app.getPath("userData"), "window-state.json");
  const windowState = loadWindowState(windowStatePath);
  const icon = join(
    app.isPackaged ? process.resourcesPath : app.getAppPath(),
    app.isPackaged ? "icons" : "build",
    process.platform === "win32" ? "icon.ico" : "icon.png",
  );
  if (process.platform === "darwin") app.dock?.setIcon(icon);
  mainWindow = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    show: false,
    ...(hiddenTest ? { skipTaskbar: true, focusable: false } : {}),
    autoHideMenuBar: true,
    icon,
    backgroundColor: "#16151a",
    titleBarStyle: "hidden",
    titleBarOverlay: process.platform === "darwin" ? { height: 48 } : false,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(visibleRunner ? { additionalArguments: ["--verbo-visible-runner"] } : {}),
      ...(hiddenTest ? { backgroundThrottling: false, offscreen: true } : {}),
    },
  });
  rememberWindowState(mainWindow, windowStatePath);
  if (hiddenTest) mainWindow.webContents.setAudioMuted(true);
  else if (!visibleRunner) registerReplyNotifications(mainWindow);

  mainWindow.on("ready-to-show", () => {
    if (hiddenTest) return;
    if (windowState.maximized) mainWindow?.maximize();
    mainWindow?.show();
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (visibleRunner) return { action: "deny" };
    void resolvePublicUrl(details.url)
      .then((destination) => shell.openExternal(destination.url.href))
      .catch(() => {});
    return { action: "deny" };
  });

  registerIpc(mainWindow);
  const runner = getVisualRunner();
  if (runner) registerVisualRunnerIpc(mainWindow, runner);

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

app.whenReady().then(async () => {
  electronApp.setAppUserModelId("com.alotropico.verbo");

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(
      !hiddenTest && !visibleRunner && webContents.id === mainWindow?.webContents.id && allowsMicrophoneRequest(permission, mediaTypes),
    );
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) => {
    return (
      !hiddenTest &&
      !visibleRunner &&
      webContents?.id === mainWindow?.webContents.id &&
      allowsMicrophoneCheck(permission, details.mediaType)
    );
  });

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const devExtras = is.dev
      ? " script-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:11434 http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*"
      : " script-src 'self'; connect-src 'self' http://127.0.0.1:11434";
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          `default-src 'self';${devExtras}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; frame-src 'none';`,
        ],
      },
    });
  });

  app.on("browser-window-created", (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  try {
    const database = getDatabase();
    stopDiagnosticMaintenance = startDiagnosticMaintenance(database);

    createAssetStore(database, join(app.getPath("userData"), "attachments")).sweep(Date.now());
    turnDispatcher();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Startup failed.";
    if (hiddenTest) console.error("Verbo failed to start:", message);
    else dialog.showErrorBox("Verbo failed to start", message);
    app.quit();
    return;
  }
  try {
    const updates = await startApplicationUpdates({
      version: app.getVersion(),
      resources: process.resourcesPath,
      packaged: app.isPackaged,
      isolated: !!(hiddenTest || visibleRunner),
      beforeInstall: createUpdateShutdown({
        busy: () => !!(liveTurnIds().length || turnDispatcher().activeTurn()),
        stopAdmission: () => {
          applicationExitGate.begin();
          quitting = true;
        },
        stopProcesses: async () => {
          if (projectProcesses) {
            processShutdown ??= projectProcesses.shutdown().finally(() => {
              processShutdownComplete = true;
            });
            await processShutdown;
          }
        },
        stopServices: () => shutdownServices(),
      }),
    });
    configureApplicationUpdates(updates.controller);
    stopUpdates = updates.stop;
  } catch (error) {
    configureApplicationUpdates(
      createUpdateController({
        version: app.getVersion(),
        unavailableReason: "Update support could not initialize. Use release downloads for this build.",
      }),
    );
    console.warn("Update service could not initialize:", error instanceof Error ? error.message : "Unknown update error");
  }
  createWindow();
  if (visibleRunner) {
    shutdownServices = bootstrapVisualRunner(visibleRunner);
  } else {
    // Service readiness must never gate showing or navigating the window.
    const starting = serviceManager(app.getAppPath(), {
      voiceEnabled: !hiddenTest,
      ...(app.isPackaged ? { resourcesRoot: join(process.resourcesPath, "services") } : {}),
    });
    shutdownServices = async () => {
      await (await starting).shutdown();
    };
    void starting
      .then(async (services) => {
        if (quitting) {
          await services.shutdown();
          return;
        }
        await services.boot();
        if (!hiddenTest && !quitting)
          void voiceBridge()
            .status()
            .then((status) => {
              if (status.ok) {
                console.log("Voice service reachable.");
                return;
              }
              console.log(`${status.detail}`);
            })
            .catch((error: unknown) => {
              const message = error instanceof Error ? error.message : "Voice status failed.";
              console.log(`${message} Typed chat still works.`);
            });
      })
      .catch((error: unknown) => {
        console.warn("Background services could not start:", error instanceof Error ? error.message : "Unknown startup error");
      });
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (projectProcesses && !processShutdownComplete) {
    event.preventDefault();
    processShutdown ??= projectProcesses.shutdown().finally(() => {
      processShutdownComplete = true;
      app.quit();
    });
  }
  quitting = true;
  stopUpdates();
  stopDiagnosticMaintenance();
  resetWebClient();
  closeDatabase();
});

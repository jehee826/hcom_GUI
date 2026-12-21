import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import type { CodexSandboxMode } from '../src/codex/index.ts';
import { ProjectManager } from '../src/runtime/index.ts';
import { startGuiServer, type GuiServerHandle } from '../src/server/index.ts';
import { defaultCodexCandidates, resolveExecutable } from '../src/server/diagnostics.ts';
import { assertAuthorizedIpcEvent, isPathWithinAllowedRoots, resolveLocalFileTarget } from './local-file.ts';

// Windows에서 네이티브 창을 최대화할 때 발생하는 화면 깜빡임을 방지한다.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-direct-composition');
}

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(CURRENT_DIR, '..');
const WEB_DIR = resolve(DIST_DIR, 'web');
const PRELOAD_PATH = resolve(CURRENT_DIR, 'preload.cjs');
const ICON_PATH = existsSync(resolve(DIST_DIR, 'assets', 'icon.png'))
  ? resolve(DIST_DIR, 'assets', 'icon.png')
  : resolve(DIST_DIR, '..', 'build', 'icon.png');

let mainWindow: BrowserWindow | null = null;
let manager: ProjectManager | null = null;
let serverHandle: GuiServerHandle | null = null;
let isQuitting = false;
let shutdownPromise: Promise<void> | null = null;

function resolveDataDir(): string {
  if (process.env.HCOM_GUI_DATA_DIR?.trim()) {
    return resolve(process.env.HCOM_GUI_DATA_DIR.trim());
  }
  if (process.env.LOCALAPPDATA?.trim()) {
    return join(process.env.LOCALAPPDATA.trim(), 'hcom_gui');
  }
  return app.getPath('userData');
}

function parseWorkerSettings(): Record<string, unknown> | undefined {
  const raw = process.env.HCOM_GUI_WORKER_SETTINGS?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function resolveCodexModel(): string | undefined {
  const raw = process.env.HCOM_GUI_MODEL;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'default' || trimmed === 'auto') return undefined;
  return trimmed;
}

function resolveCodexEffort(): string | undefined {
  const raw = process.env.HCOM_GUI_EFFORT?.trim();
  return raw || undefined;
}

function resolveDisplayVersion(): string {
  try {
    const pkgPath = resolve(DIST_DIR, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { hcomDisplayVersion?: unknown };
    if (typeof pkg.hcomDisplayVersion === 'string' && pkg.hcomDisplayVersion.trim()) {
      return pkg.hcomDisplayVersion.trim();
    }
  } catch {}
  return app.getVersion();
}

function resolveCodexSandbox(): CodexSandboxMode {
  const raw = process.env.HCOM_GUI_CODEX_SANDBOX?.trim();
  if (raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access') {
    return raw;
  }
  return 'workspace-write';
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function shutdownAndExit(code = 0): Promise<void> {
  if (!shutdownPromise) {
    isQuitting = true;
    shutdownPromise = (async () => {
      try {
        if (manager) await manager.shutdownAll();
      } catch {}
      try {
        if (serverHandle) await serverHandle.close();
      } catch {}
    })();
  }
  await shutdownPromise;
  app.exit(code);
}

function createWindow(baseUrl: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1340,
    height: 860,
    minWidth: 940,
    minHeight: 620,
    title: 'hcom_gui',
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    icon: existsSync(ICON_PATH) ? ICON_PATH : undefined,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(parsed.toString());
      }
    } catch {}
    return { action: 'deny' };
  });
  const allowedOrigin = new URL(baseUrl).origin;
  const preventDisallowedNavigation = (event: Electron.Event, targetUrl: string): void => {
    try {
      if (new URL(targetUrl).origin !== allowedOrigin) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  };
  win.webContents.on('will-navigate', preventDisallowedNavigation);
  win.webContents.on('will-redirect', preventDisallowedNavigation);
  win.webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });

  win.on('close', event => {
    if (!isQuitting) {
      event.preventDefault();
      void shutdownAndExit(0);
    }
  });

  void win.loadURL(`${baseUrl}/index.html`);
  return win;
}

async function startApp(): Promise<void> {
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const codexCommand = resolveExecutable(
    process.env.HCOM_GUI_CODEX_PATH?.trim() || undefined,
    'codex',
    defaultCodexCandidates(),
  ) ?? 'codex.exe';
  const codexModel = resolveCodexModel();
  const workerSettings = parseWorkerSettings();

  manager = new ProjectManager({
    dataDir,
    codexCommand,
    model: codexModel,
    codexEffort: resolveCodexEffort(),
    codexSandbox: resolveCodexSandbox(),
    workerSettings,
  });

  const displayVersion = resolveDisplayVersion();

  serverHandle = await startGuiServer({
    manager,
    appVersion: displayVersion,
    staticDir: WEB_DIR,
    codexCommand,
  });
  manager.recoverInterruptedRequests();

  const authorizeIpc = (event: IpcMainInvokeEvent): void => {
    const activeWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    assertAuthorizedIpcEvent(event, activeWindow?.webContents, serverHandle!.baseUrl);
  };

  ipcMain.handle('hcomGui:getConfig', event => {
    authorizeIpc(event);
    return {
      baseUrl: serverHandle!.baseUrl,
      token: serverHandle!.token,
      version: displayVersion,
      dataDir,
    };
  });

  ipcMain.handle('hcomGui:setWindowTheme', (event, theme: unknown) => {
    authorizeIpc(event);
    if (theme === 'light' || theme === 'dark') {
      mainWindow?.setBackgroundColor(theme === 'dark' ? '#141518' : '#ffffff');
    }
  });

  ipcMain.handle('hcomGui:revealLocalFile', async (event, reference: unknown) => {
    authorizeIpc(event);
    try {
      const target = resolveLocalFileTarget(reference);
      await lstat(target);
      const realTarget = await realpath(target).catch(() => target);
      const allowedRoots: string[] = [join(dataDir, 'projects')];
      if (manager) {
        for (const item of manager.listProjects()) {
          allowedRoots.push(item.project.rootPath);
          for (const worker of item.workers) allowedRoots.push(worker.cwd);
        }
      }
      if (!isPathWithinAllowedRoots(realTarget, allowedRoots)) {
        const browser = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
        const choice = browser
          ? await dialog.showMessageBox(browser, {
            type: 'question',
            buttons: ['취소', '파일 위치 열기'],
            defaultId: 0,
            cancelId: 0,
            title: '외부 파일 위치 열기 확인',
            message: '등록된 프로젝트·첨부 경로 밖의 파일 위치를 열려고 합니다.',
            detail: realTarget,
          })
          : await dialog.showMessageBox({
            type: 'question',
            buttons: ['취소', '파일 위치 열기'],
            defaultId: 0,
            cancelId: 0,
            title: '외부 파일 위치 열기 확인',
            message: '등록된 프로젝트·첨부 경로 밖의 파일 위치를 열려고 합니다.',
            detail: realTarget,
          });
        if (choice.response !== 1) return { error: '사용자가 외부 파일 위치 열기를 취소했습니다.' };
      }
      shell.showItemInFolder(realTarget);
      return {};
    } catch {
      return { error: '파일 위치를 열 수 없습니다. 경로와 파일 존재 여부를 확인해 주세요.' };
    }
  });

  ipcMain.handle('hcomGui:pickFolder', async event => {
    authorizeIpc(event);
    const browser = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = browser
      ? await dialog.showOpenDialog(browser, {
        title: '로컬 Git 프로젝트 폴더 선택',
        properties: ['openDirectory'],
      })
      : await dialog.showOpenDialog({
        title: '로컬 Git 프로젝트 폴더 선택',
        properties: ['openDirectory'],
      });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0]!;
  });

  mainWindow = createWindow(serverHandle.baseUrl);
}

const gotSingleInstanceLock = process.env.HCOM_GUI_ALLOW_MULTI_INSTANCE === '1'
  ? true
  : app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  app.on('before-quit', () => { isQuitting = true; });
  app.on('window-all-closed', () => {
    if (!isQuitting) void shutdownAndExit(0);
  });
  process.on('SIGINT', () => { void shutdownAndExit(0); });
  process.on('SIGTERM', () => { void shutdownAndExit(0); });

  app.whenReady()
    .then(startApp)
    .catch(error => {
      const msg = error instanceof Error ? error.stack ?? error.message : String(error);
      dialog.showErrorBox('hcom_gui 시작 오류', msg);
      void shutdownAndExit(1);
    });
}

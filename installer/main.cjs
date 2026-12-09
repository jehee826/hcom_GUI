const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Installer } = require('./backend.cjs');
const manifest = JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'payload.json'), 'utf8'));
app.setPath('userData', path.join(app.getPath('temp'), 'hcom-gui-setup-profile'));
let win, installer;
const localData = process.env.LOCALAPPDATA || app.getPath('appData');
const installConfig = {
  ...manifest,
  payloadPath: path.join(process.resourcesPath, 'payload.exe'),
  defaultPath: path.join(localData, 'Programs', manifest.productName),
  dataPath: path.join(localData, 'hcom_gui'),
  desktopPath: app.getPath('desktop'),
  startMenuPath: path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  homePath: app.getPath('home'),
  installerCachePath: path.join(localData, manifest.cacheDir, 'installer.exe'),
  protectedPaths: [path.join(localData, 'hcom_gui'), process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files', process.resourcesPath],
};
installer = new Installer(installConfig);
const page = path.join(__dirname, 'ui', 'index.html');
function authorize(event) {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('허용되지 않은 요청입니다.');
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => { authorize(event); try { return { ok: true, value: await fn(...args) }; } catch (error) { return { ok: false, error: error.message }; } });
}
handle('setup:info', () => installer.info());
handle('setup:folder', async () => {
  const result = await dialog.showOpenDialog(win, { title: '설치 폴더 선택', defaultPath: (await installer.info()).installPath, properties: ['openDirectory', 'createDirectory', 'promptToCreate'] });
  return result.canceled ? null : result.filePaths[0];
});
handle('setup:install', options => {
  if (!options || typeof options.installPath !== 'string' || typeof options.desktopShortcut !== 'boolean') throw new Error('설치 옵션을 확인해 주세요.');
  return installer.install(options, value => win?.webContents.send('setup:progress', value));
});
handle('setup:finish', async launch => {
  if (installer.busy) throw new Error('파일 적용이 끝날 때까지 기다려 주세요.');
  if (launch === true) await installer.launch();
  app.quit();
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { win?.restore(); win?.focus(); });
  app.whenReady().then(async () => {
    win = new BrowserWindow({ width: 980, height: 665, minWidth: 780, minHeight: 640, frame: false, resizable: false, autoHideMenuBar: true, backgroundColor: '#ffffff', icon: path.join(__dirname, 'ui', 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.on('close', event => { event.preventDefault(); win.webContents.send('setup:close'); });
    await win.loadFile(page);
  });
}
app.on('before-quit', event => {
  if (installer.busy) event.preventDefault();
  else if (win) win.removeAllListeners('close');
});
app.on('window-all-closed', () => app.quit());

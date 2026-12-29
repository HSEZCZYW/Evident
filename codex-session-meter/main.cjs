const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('node:path');
const { Sessions } = require('./sessions.cjs');

const EXPANDED_HEIGHT = 385;
const COMPACT_HEIGHT = 205;
const sessions = new Sessions();
let panel;
let pending = Promise.resolve();

app.setName('Codex 会话统计');
app.setPath('userData', path.join(app.getPath('appData'), 'Codex Session Meter'));
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!panel) return;
    if (panel.isMinimized()) panel.restore();
    panel.focus();
  });
  app.whenReady().then(createPanel);
  app.on('window-all-closed', () => app.quit());
}

function createPanel() {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = Math.min(650, workArea.width);
  panel = new BrowserWindow({
    width,
    height: EXPANDED_HEIGHT,
    x: workArea.x + workArea.width - width - 16,
    y: workArea.y + workArea.height - EXPANDED_HEIGHT - 20,
    show: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#11171b',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#11171b', symbolColor: '#c0cbd0', height: 49 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  panel.webContents.on('will-navigate', (event) => event.preventDefault());
  panel.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));

  handle('snapshot', (requested) => {
    const next = pending.then(() => sessions.snapshot(requested));
    pending = next.catch(() => {});
    return next;
  });
  handle('pin', () => {
    panel.setAlwaysOnTop(!panel.isAlwaysOnTop());
    return panel.isAlwaysOnTop();
  });
  handle('compact', (compact) => {
    if (typeof compact !== 'boolean') return;
    const bounds = panel.getBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    const height = compact ? COMPACT_HEIGHT : EXPANDED_HEIGHT;
    const y = Math.max(workArea.y, Math.min(bounds.y + bounds.height - height, workArea.y + workArea.height - height));
    panel.setBounds({ ...bounds, y, height });
  });

  const initialThread = process.argv.find((arg) => arg.startsWith('--thread='))?.slice(9) ?? '';
  panel.once('ready-to-show', () => panel.show());
  panel.loadFile(path.join(__dirname, 'index.html'), { query: { thread: initialThread } });
}

function handle(name, handler) {
  ipcMain.handle(`meter:${name}`, (event, ...args) => {
    if (event.sender === panel.webContents && event.senderFrame === panel.webContents.mainFrame) return handler(...args);
    return undefined;
  });
}

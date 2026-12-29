const { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');
const { Sessions } = require('./sessions.cjs');
const { METRIC_COUNT, STRIP_SIZE, overlayPlacement, detailBounds, containsPoint } = require('./overlay-position.cjs');

const login = { path: process.execPath, args: [__filename] };
const trackerFile = path.join(__dirname, '..', '.local', 'codex-meter-build', 'bin', 'CodexTracker', 'release', 'CodexTracker.exe');
const sessions = new Sessions();
let strip;
let detail;
let tray;
let tracker;
let target = null;
let targetRevision = 0;
let stats = null;
let placement = null;
let lastObservation = 0;
let resolving = false;
let resolved;
let hover = null;
let renderedDetail;
let quitting = false;
let refreshTimer;
let restartTimer;

app.setName('Codex 浮动状态条');
app.setPath('userData', path.join(app.getPath('appData'), 'Codex Session Meter Overlay'));
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start).catch(reportStartupError);

async function start() {
  strip = makeWindow('strip');
  detail = makeWindow('detail');
  detail.setIgnoreMouseEvents(true);
  ipcMain.on('meter-overlay:hover', ({ sender }, value) => {
    if (sender !== strip.webContents) return;
    hover = Number.isInteger(value) && value >= 0 && value < METRIC_COUNT ? value : null;
    showDetail();
  });
  app.on('before-quit', () => {
    quitting = true;
    clearInterval(refreshTimer);
    clearTimeout(restartTimer);
    tracker?.kill();
  });

  tray = new Tray(trayIcon());
  tray.setToolTip('Codex 浮动状态条');
  updateTrayMenu();
  await Promise.all([
    strip.loadFile(path.join(__dirname, 'overlay.html'), { query: { view: 'strip' } }),
    detail.loadFile(path.join(__dirname, 'overlay.html'), { query: { view: 'detail' } }),
  ]);
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, moveStrip);
  }
  startTracker();
  refreshTimer = setInterval(() => {
    const silence = Date.now() - lastObservation;
    if (silence > 1800) acceptObservation(null);
    if (silence > 5000) tracker?.kill();
    void refreshStats();
  }, 950);
}

function makeWindow(view) {
  const window = new BrowserWindow({
    title: view === 'strip' ? 'Codex 浮动状态条' : 'Codex 状态详情',
    ...(view === 'strip' ? STRIP_SIZE : { width: 292, height: 176 }),
    show: false, frame: false, transparent: true, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, resizable: false, movable: false,
    maximizable: false, fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  return window;
}

function trayIcon() {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (const [left, height] of [[2, 5], [7, 9], [12, 13]]) {
    for (let y = size - height - 1; y < size - 1; y += 1) {
      for (let x = left; x < left + 2; x += 1) {
        pixels.set([194, 229, 139, 255], (y * size + x) * 4);
      }
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

function updateTrayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Codex 浮动状态条', enabled: false },
    {
      label: '随 Windows 登录启动', type: 'checkbox', checked: app.getLoginItemSettings(login).openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ ...login, openAtLogin: item.checked });
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    { label: '退出浮动状态条', click: () => app.quit() },
  ]));
}

function startTracker() {
  if (quitting) return;
  const child = spawn(trackerFile, [], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  tracker = child;
  lastObservation = Date.now();
  const input = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  input.on('line', (line) => {
    let observation = null;
    try { observation = JSON.parse(line); } catch { /* Invalid samples stay hidden. */ }
    lastObservation = Date.now();
    acceptObservation(observation);
  });
  child.once('error', () => {
    if (!quitting) reportStartupError(new Error('找不到定位程序，请重新运行 launch-overlay.cmd。'));
  });
  child.once('close', () => {
    input.close();
    if (tracker !== child) return;
    tracker = null;
    acceptObservation(null);
    if (!quitting) restartTimer = setTimeout(startTracker, 1200);
  });
}

function isRect(bounds) {
  return bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) &&
    bounds.width > 0 && bounds.height > 0;
}

function acceptObservation(observation) {
  if (typeof observation?.title !== 'string' || !observation.title || typeof observation.windowId !== 'string' ||
      !isRect(observation.frame) || !Array.isArray(observation.controls)) observation = null;
  else observation.controls = observation.controls.filter(isRect);

  if (target?.title !== observation?.title || target?.windowId !== observation?.windowId) {
    targetRevision++;
    stats = null;
    resolved = null;
    hideOverlay();
  }
  target = observation;
  if (stats) moveStrip();
  else if (target) void refreshStats();
}

async function refreshStats() {
  const title = target?.title;
  const revision = targetRevision;
  if (!title || resolving || (!stats && resolved?.title === title && Date.now() < resolved.retryAfter)) return;
  resolving = true;
  try {
    if (resolved?.title !== title || Date.now() >= resolved.retryAfter) {
      const id = await sessions.resolveTitle(title);
      if (revision !== targetRevision) return;
      resolved = { title, id, retryAfter: Date.now() + 3500 };
    }
    const result = resolved.id ? await sessions.snapshot(resolved.id) : null;
    if (revision !== targetRevision || quitting) return;
    stats = result?.stats ?? null;
    if (!stats) {
      hideOverlay();
      return;
    }
    strip.webContents.send('meter-overlay:stats', stats);
    moveStrip();
  } catch {
    if (revision === targetRevision) {
      stats = null;
      hideOverlay();
    }
  } finally {
    resolving = false;
  }
}

function hideOverlay() {
  placement = null;
  hover = null;
  renderedDetail = null;
  if (strip.isVisible()) strip.hide();
  if (detail.isVisible()) detail.hide();
}

function setBounds(window, bounds) {
  const current = window.getBounds();
  if (Object.keys(bounds).some((key) => bounds[key] !== current[key])) window.setBounds(bounds);
}

function moveStrip() {
  if (quitting || !target || !stats) return;
  placement = overlayPlacement(target, screen);
  if (!placement) {
    hideOverlay();
    return;
  }
  setBounds(strip, placement.strip);
  if (!strip.isVisible()) strip.showInactive();
  showDetail();
}

function showDetail() {
  const cursor = placement && hover != null && screen.getCursorScreenPoint();
  if (cursor && !containsPoint(placement.strip, cursor)) hover = null;
  const bounds = hover != null && placement && stats && strip.isVisible() ? detailBounds(placement, hover) : null;
  if (!bounds) {
    if (detail.isVisible()) detail.hide();
    return;
  }
  setBounds(detail, bounds);
  if (renderedDetail?.index !== hover || renderedDetail.stats !== stats) {
    renderedDetail = { index: hover, stats };
    detail.webContents.send('meter-overlay:detail', renderedDetail);
  }
  if (!detail.isVisible()) detail.showInactive();
}

function reportStartupError(error) {
  process.stderr.write(`Codex 浮动状态条：${error.message}\n`);
  app.quit();
}

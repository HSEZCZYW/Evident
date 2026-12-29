const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { Sessions } = require('./sessions.cjs');
const { overlayPlacement, detailBounds, METRIC_COUNT } = require('./overlay-position.cjs');
const { stripContent, detailContent } = require('./overlay.js');

const sessions = new Sessions();
let displays = [];
let target;
let identity;
let cached;
let lastMessage = '';
let lastObservation = Date.now();
let busy = false;
let tracker;
let stopping = false;

function send(message) {
  const line = JSON.stringify(message);
  if (line !== lastMessage) process.stdout.write(`${line}\n`);
  lastMessage = line;
}

function nativePlacement() {
  const intersecting = displays.filter(({ bounds }) =>
    target.frame.x < bounds.x + bounds.width && target.frame.x + target.frame.width > bounds.x &&
    target.frame.y < bounds.y + bounds.height && target.frame.y + target.frame.height > bounds.y);
  const rightEdge = (display) => Math.min(target.frame.x + target.frame.width, display.bounds.x + display.bounds.width);
  intersecting.sort((a, b) => rightEdge(b) - rightEdge(a));
  for (const { bounds, workArea, scale } of intersecting) {
    const toDip = (_, rect) => ({
      x: (rect.x - bounds.x) / scale, y: (rect.y - bounds.y) / scale,
      width: rect.width / scale, height: rect.height / scale,
    });
    const toPixels = (rect) => rect && ({
      x: bounds.x + Math.round(rect.x * scale), y: bounds.y + Math.round(rect.y * scale),
      width: Math.round(rect.width * scale), height: Math.round(rect.height * scale),
    });
    const placement = overlayPlacement(target, {
      getAllDisplays: () => [{ bounds: toDip(null, bounds), workArea: toDip(null, workArea) }],
      dipToScreenRect: () => bounds,
      screenToDipRect: toDip,
    });
    if (placement) return {
      scale, strip: toPixels(placement.strip),
      popups: Array.from({ length: METRIC_COUNT }, (_, index) => toPixels(detailBounds(placement, index))),
    };
  }
  return null;
}

function render() {
  const placement = target && cached?.stats && nativePlacement();
  if (!placement) return send(null);
  const { stats } = cached;
  send({ ...placement, values: stripContent(stats),
    details: Array.from({ length: METRIC_COUNT }, (_, index) => detailContent(index, stats)) });
}

async function refresh() {
  if (busy || !target) return;
  busy = true;
  const expected = identity;
  const title = target.title;
  try {
    const lookup = cached?.lookup ?? 0;
    const stale = Date.now() - lookup > 3500;
    const id = stale ? await sessions.resolveTitle(title) : cached.id;
    if (expected !== identity) return;
    const result = id ? await sessions.snapshot(id) : null;
    if (expected !== identity) return;
    cached = { id, lookup: stale ? Date.now() : lookup, stats: result?.stats };
    render();
  } catch {
    if (expected === identity) {
      cached = null;
      render();
    }
  } finally {
    busy = false;
    if (expected !== identity && target) void refresh();
  }
}

function observe(next) {
  if (target?.windowId !== next?.windowId || target?.title !== next?.title) {
    identity = Symbol();
    cached = null;
  }
  target = next;
  render();
  if (target && !cached) void refresh();
}

function startTracker() {
  if (stopping) return;
  const child = spawn(process.argv[2], [], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  tracker = child;
  lastObservation = Date.now();
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    lastObservation = Date.now();
    try { observe(JSON.parse(line)); } catch { observe(null); }
  });
  child.on('error', (error) => process.stderr.write(`${error.message}\n`));
  child.once('close', () => {
    lines.close();
    tracker = null;
    observe(null);
    if (!stopping) setTimeout(startTracker, 1200);
  });
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  displays = JSON.parse(line);
  render();
});
input.on('close', () => {
  stopping = true;
  tracker?.kill();
  process.exit();
});

startTracker();
setInterval(() => {
  const silence = Date.now() - lastObservation;
  if (silence > 1800) observe(null);
  if (silence > 5000) tracker?.kill();
  void refresh();
}, 950);

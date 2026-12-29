const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { SessionStats } = require('../codex-session-meter/stats.cjs');
const { RolloutReader, uniqueThreadTitle } = require('../codex-session-meter/sessions.cjs');
const { panelServer, HOST } = require('../codex-session-meter/server.cjs');
const { overlayPlacement, detailBounds } = require('../codex-session-meter/overlay-position.cjs');

const thread = '00000000-0000-0000-0000-000000000001';
const start = Date.parse('2026-12-26T10:00:00Z');

function stamp(ms) {
  return new Date(start + ms).toISOString();
}

function usage(input, cached, output) {
  return { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output };
}

function event(type, ms, fields = {}) {
  return { type: 'event_msg', timestamp: stamp(ms), payload: { type, turn_id: 'turn', ...fields } };
}

function record(id, ms, latest, total) {
  return {
    type: 'token_usage_record', timestamp: stamp(ms),
    payload: { turn_id: 'turn', response_id: id, usage: latest, turn_token_usage: total, thread_token_usage: total },
  };
}

test('overlapping tools count once and current context stays separate from cumulative tokens', () => {
  const stats = new SessionStats(thread);
  stats.ingest(event('task_started', 0, { model_context_window: 2000 }));
  stats.ingest(record('response-1', 1000, usage(100, 20, 30), usage(100, 20, 30)));
  for (const [id, from, to] of [['command', 1000, 4000], ['mcp', 2000, 6000]]) {
    stats.ingest(event('item_completed', to, {
      item: { type: 'McpToolCall', id }, started_at_ms: start + from, completed_at_ms: start + to,
    }));
  }
  const latest = usage(500, 400, 70);
  const total = usage(600, 420, 100);
  stats.ingest(record('response-2', 9000, latest, total));
  stats.ingest(record('response-2', 9001, latest, total));
  stats.ingest(event('token_count', 9002, { info: { total_token_usage: total, last_token_usage: latest } }));
  stats.ingest(event('task_complete', 10000, { duration_ms: 10000, time_to_first_token_ms: 650 }));
  const result = stats.snapshot();
  assert.equal(result.rounds, 1);
  assert.equal(result.steps, 2);
  assert.equal(result.toolMs, 5000);
  assert.equal(result.nonToolMs, 5000);
  assert.equal(result.ttftMs, 650);
  assert.equal(result.tps, 20);
  assert.equal(result.tokens.total, 700);
  assert.equal(result.tokens.uncached, 180);
  assert.equal(result.tokens.cacheHit, 0.7);
  assert.equal(result.context.used, 570);
  assert.equal(result.context.ratio, 570 / 2000);
});

test('compaction can lower context without decrementing cumulative usage', () => {
  const stats = new SessionStats(thread);
  const total = usage(800, 700, 50);
  stats.ingest(event('task_started', 0, { model_context_window: 1000 }));
  stats.ingest(record('response-1', 1000, total, total));
  stats.ingest({ type: 'compacted', timestamp: stamp(1100), payload: {} });
  assert.equal(stats.snapshot().context.used, null);
  stats.ingest(event('token_count', 1200, { info: { total_token_usage: usage(700, 620, 40), last_token_usage: usage(80, 0, 0) } }));
  const result = stats.snapshot();
  assert.equal(result.tokens.total, 850);
  assert.equal(result.context.used, 80);
  assert.equal(result.context.estimated, true);
  assert.equal(result.context.input, null);
});

test('rollout reader consumes partial JSONL appends once and recovers after truncation', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-session-meter-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'rollout.jsonl');
  const initial = `${JSON.stringify(event('task_started', 0, { model_context_window: 1000 }))}\n`;
  const next = `${JSON.stringify(record('response-你好', 1000, usage(10, 5, 3), usage(10, 5, 3)))}\n`;
  const buffer = Buffer.from(next);
  const split = buffer.indexOf(Buffer.from('你')) + 1;
  await fs.writeFile(file, Buffer.concat([Buffer.from(initial), buffer.subarray(0, split)]));
  const reader = new RolloutReader({ file, id: thread });
  assert.equal((await reader.read()).tokens, null);
  await fs.appendFile(file, buffer.subarray(split));
  assert.equal((await reader.read()).steps, 1);
  assert.equal((await reader.read()).tokens.total, 13);
  await fs.writeFile(file, initial);
  assert.equal((await reader.read()).steps, 0);
  assert.equal((await reader.read()).tokens, null);
});

test('the Codex panel returns only the chosen session stats to its own page', async (t) => {
  const server = panelServer({
    async snapshot(requested) {
      assert.equal(requested, thread);
      return { selected: requested, stats: { steps: 3 }, threads: [{ title: 'Private title' }] };
    },
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://${HOST}:${server.address().port}`;
  const api = `${base}/api/snapshot?thread=${thread}`;
  const headers = { 'X-Codex-Session-Meter': '1' };
  assert.equal((await fetch(api)).status, 403);
  assert.equal((await fetch(api, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(`${base}/api/snapshot`, { headers })).status, 400);
  const response = await fetch(api, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { selected: thread, stats: { steps: 3 }, threads: [] });
});

test('overlay title matching identifies an older selected session and rejects ambiguous or missing titles', () => {
  const newer = '00000000-0000-0000-0000-000000000002';
  const oldTitle = 'Compare results from the earlier Codex session';
  const rows = [{ id: newer, title: 'Current work' }, { id: thread, title: oldTitle }];
  assert.equal(uniqueThreadTitle(rows, oldTitle), thread);
  assert.equal(uniqueThreadTitle(rows, 'Compare results from the earlier…'), thread);
  assert.equal(uniqueThreadTitle(rows, 'Compare…'), null);
  assert.equal(uniqueThreadTitle(rows, 'Archived chat without a local log'), null);
  const duplicates = [...rows, { id: '00000000-0000-0000-0000-000000000003', title: oldTitle }];
  assert.equal(uniqueThreadTitle(duplicates, oldTitle), null);
  const prefixes = [...rows, { id: '00000000-0000-0000-0000-000000000003', title: `${oldTitle} and cache usage` }];
  assert.equal(uniqueThreadTitle(prefixes, 'Compare results from the earlier…'), null);
});

const rect = (x, y, width, height) => ({ x, y, width, height });
const primary = { bounds: rect(0, 0, 1600, 960), workArea: rect(0, 0, 1600, 920) };
const desktop = {
  getAllDisplays: () => [primary], dipToScreenRect: (_window, bounds) => bounds,
  screenToDipRect: (_window, bounds) => bounds,
};

test('the strip follows the right edge and all four details stay inside Codex', () => {
  const initial = overlayPlacement({ frame: rect(100, 100, 1000, 700), controls: [] }, desktop);
  assert.deepEqual(initial.strip, rect(1106, 362, 62, 176));
  for (const index of [0, 1, 2, 3]) {
    const detail = detailBounds(initial, index);
    assert.ok(detail.x >= initial.frame.x && detail.x + detail.width < 1100);
    assert.ok(detail.y >= initial.frame.y && detail.y + detail.height <= 800);
  }
  assert.equal(detailBounds(initial, 3).y + detailBounds(initial, 3).height / 2, 516);
  const moved = overlayPlacement({ frame: rect(260, 150, 800, 580), controls: [] }, desktop);
  assert.deepEqual(moved.strip, rect(1066, 352, 62, 176));

  const frame = rect(0, 0, 1600, 920);
  const controls = [rect(1500, 340, 100, 225)];
  const maximized = overlayPlacement({ frame, controls }, desktop);
  assert.deepEqual(maximized.strip, rect(1529, 571, 62, 176));
  assert.ok(detailBounds(maximized, 2).x + detailBounds(maximized, 2).width < maximized.strip.x);
  assert.equal(overlayPlacement({ frame, controls: [rect(1490, 60, 110, 850)] }, desktop), null);
});

test('mixed-DPI positioning converts one display at a time and works at negative coordinates', () => {
  const secondary = { bounds: rect(-1280, 0, 1280, 800), workArea: rect(-1280, 0, 1280, 760) };
  const mixed = {
    getAllDisplays: () => [primary, secondary],
    dipToScreenRect: (_window, bounds) => bounds.x < 0 ? bounds : rect(0, 0, 2400, 1440),
    screenToDipRect: (_window, bounds) => {
      if (bounds.x < 0) {
        assert.ok(bounds.x + bounds.width <= 0);
        return bounds;
      }
      return rect(bounds.x / 1.5, bounds.y / 1.5, bounds.width / 1.5, bounds.height / 1.5);
    },
  };
  const acrossDisplays = overlayPlacement({ frame: rect(-600, 150, 1650, 900), controls: [] }, mixed);
  assert.deepEqual(acrossDisplays.strip, rect(706, 312, 62, 176));
  const onSecondary = overlayPlacement({ frame: rect(-1200, 100, 1000, 650), controls: [] }, mixed);
  assert.deepEqual(onSecondary.strip, rect(-194, 337, 62, 176));
});

test('the context row renders exact counts, estimates and unavailable fields separately', async () => {
  const file = path.resolve(__dirname, '../codex-session-meter/overlay.js');
  const labels = Object.fromEntries(['strip', 'tokens', 'cache', 'time', 'context'].map((id) => [id, {}]));
  labels.strip.addEventListener = () => {};
  let render;
  const sandbox = vm.createContext({
    URLSearchParams, location: { search: '?view=strip' },
    document: { getElementById: (id) => labels[id], querySelectorAll: () => [] },
    window: { overlayMeter: { onStats: (handler) => { render = handler; } } },
  });
  vm.runInContext(await fs.readFile(file, 'utf8'), sandbox, { filename: file });
  const detail = (index, stats) => JSON.parse(JSON.stringify(sandbox.detailContent(index, stats)));
  const stats = { context: { ratio: 0.1234, used: 12340, window: 100000, input: 12000, output: 340 } };
  render(stats);
  assert.equal(labels.context.textContent, '12.3%');
  assert.deepEqual(detail(3, stats), ['上下文', '12.3%', [
    ['已用', '12,340 tok'], ['窗口上限', '100,000 tok'], ['输入', '12,000 tok'], ['输出', '340 tok'],
  ]]);
  assert.deepEqual(detail(0, stats)[2].map(([label]) => label), ['总输入', '总输出', '推理输出']);

  const compacted = { context: { ratio: 0.08, used: 8000, window: 100000, estimated: true } };
  render(compacted);
  assert.equal(labels.context.textContent, '≈8%');
  assert.deepEqual(detail(3, compacted)[2], [
    ['已用（压缩后估算）', '≈8,000 tok'], ['窗口上限', '100,000 tok'], ['输入', '—'], ['输出', '—'],
  ]);
  render({});
  assert.equal(labels.context.textContent, '—');
  assert.ok(detail(3, {})[2].every(([, value]) => value === '—'));
});

test('overlay windows show without focus, switch session, and hide on lost or ambiguous targets', async () => {
  const file = path.resolve(__dirname, '../codex-session-meter/overlay.cjs');
  const windows = [];
  class Window {
    constructor(options) {
      this.options = options;
      this.bounds = rect(0, 0, options.width, options.height);
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, send: (_channel, payload) => { this.received = payload; },
      });
      windows.push(this);
    }
    loadFile() { return Promise.resolve(); }
    setIgnoreMouseEvents(value) { this.passThrough = value; }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    isVisible() { return Boolean(this.visible); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
  }
  const events = new EventEmitter();
  const ipcMain = new EventEmitter();
  const tracker = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() {} });
  let cursor = { x: 0, y: 0 };
  let refresh;
  let firstRatio = 0.23;
  const modules = {
    electron: {
      app: Object.assign(events, { setName() {}, getPath: () => os.tmpdir(), setPath() {},
        whenReady: async () => {}, requestSingleInstanceLock: () => true, getLoginItemSettings: () => ({}) }),
      BrowserWindow: Window, ipcMain, Tray: class { setToolTip() {} setContextMenu() {} },
      Menu: { buildFromTemplate: (items) => items }, nativeImage: { createFromBitmap() {} },
      screen: Object.assign(new EventEmitter(), desktop, { getCursorScreenPoint: () => cursor }),
    },
    'node:child_process': { spawn: () => tracker },
    './sessions.cjs': { Sessions: class {
      async resolveTitle(title) { return title === 'Ambiguous' ? null : title; }
      async snapshot(id) { return { stats: { id, context: { ratio: id === 'First' ? firstRatio : 0.41 } } }; }
    } },
    './overlay-position.cjs': require('../codex-session-meter/overlay-position.cjs'),
  };
  vm.runInNewContext(await fs.readFile(file, 'utf8'), {
    require: (name) => modules[name] ?? require(name), __dirname: path.dirname(file), __filename: file,
    process, Buffer, setInterval: (callback) => { refresh = callback; return 0; }, clearInterval, setTimeout, clearTimeout,
  }, { filename: file });
  const flushed = () => new Promise((resolve) => setImmediate(resolve));
  await flushed();
  const [strip, detail] = windows;
  assert.equal(strip.options.focusable, false);
  assert.equal(detail.options.focusable, false);
  assert.equal(detail.passThrough, true);
  const observe = async (title, frame = rect(100, 100, 1000, 700), controls = []) => {
    tracker.stdout.write(`${JSON.stringify(title && { title, frame, controls, windowId: '9' })}\n`);
    await flushed();
  };
  await observe('First');
  assert.equal(strip.received.id, 'First');
  assert.ok(strip.isVisible());
  for (const index of [0, 1, 2, 3]) {
    cursor = { x: strip.bounds.x + 12, y: strip.bounds.y + 22 + index * 44 };
    ipcMain.emit('meter-overlay:hover', { sender: strip.webContents }, index);
    assert.ok(detail.isVisible());
    assert.equal(detail.received.index, index);
    assert.equal(detail.received.stats.id, 'First');
    assert.ok(detail.bounds.x + detail.bounds.width < strip.bounds.x);
  }
  firstRatio = 0.36;
  refresh();
  await flushed();
  assert.equal(strip.received.context.ratio, 0.36);
  assert.equal(detail.received.stats.context.ratio, 0.36);
  ipcMain.emit('meter-overlay:hover', { sender: strip.webContents }, null);
  assert.ok(!detail.isVisible());
  ipcMain.emit('meter-overlay:hover', { sender: strip.webContents }, 3);
  await observe('Second');
  assert.equal(strip.received.id, 'Second');
  assert.equal(strip.received.context.ratio, 0.41);
  assert.ok(!detail.isVisible());
  ipcMain.emit('meter-overlay:hover', { sender: strip.webContents }, 3);
  assert.equal(detail.received.stats.context.ratio, 0.41);
  await observe('Ambiguous');
  assert.ok(!strip.isVisible());
  await observe('Second');
  assert.ok(strip.isVisible());
  await observe('Second', rect(0, 0, 1600, 920), [rect(1490, 60, 110, 850)]);
  assert.ok(!strip.isVisible());
  await observe('Second');
  assert.ok(strip.isVisible());
  await observe(null);
  assert.ok(!strip.isVisible());
  assert.ok(!detail.isVisible());
  tracker.stdout.end();
});

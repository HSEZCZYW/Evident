'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { archivePlot } = require('../desktop/plot-archive.cjs');

const ROOT = require('node:os').tmpdir();
const WORKER = path.resolve(__dirname, '..', 'desktop', 'plot.py');
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const SUFFIXES = { png: '.png', pdf: '.pdf', config: '.plot.json', script: '.plot.py' };

let workspace;
let dirCounter = 0;

before(async () => {
  workspace = await fs.mkdtemp(path.join(ROOT, '.plot-archive-test-'));
});

after(async () => {
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
});

function syntheticConfig(overrides = {}) {
  return {
    x: 'time',
    ys: ['signal'],
    group: 'group',
    kind: 'line',
    colors: '#1f77b4 #ff7f0e',
    markers: 'o s',
    bold: true,
    font: 'DejaVu Sans',
    size: 12,
    width: 4,
    height: 3,
    markerSize: 5,
    hatch: false,
    band: false,
    line: 2,
    grid: true,
    xlabel: 'Time',
    ylabel: 'Signal',
    title: 'Synthetic Figure',
    tickBold: false,
    legend: true,
    ...overrides,
  };
}

function syntheticRows() {
  return [
    { time: 1, group: 'A', signal: 1.0 },
    { time: 1, group: 'B', signal: 2.0 },
    { time: 2, group: 'A', signal: 2.2 },
    { time: 2, group: 'B', signal: 1.4 },
  ];
}

function makePayload(tag) {
  const pngBytes = Buffer.concat([PNG_MAGIC, Buffer.from(`synthetic-png-${tag}`)]);
  const pdfBytes = Buffer.from(`%PDF-1.4\n% synthetic-${tag}\n%%EOF\n`);
  return {
    png: `data:image/png;base64,${pngBytes.toString('base64')}`,
    pdf: pdfBytes.toString('base64'),
    pngBytes,
    pdfBytes,
  };
}

async function makeFigureDir(label) {
  dirCounter += 1;
  const dir = path.join(workspace, `${dirCounter}-${label}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function archiveSynthetic(dir, name, tag, overrides = {}) {
  const payload = makePayload(tag);
  const config = overrides.config ?? syntheticConfig({ title: `Synthetic ${tag}` });
  const rows = overrides.rows ?? syntheticRows();
  const source = overrides.source ?? `synthetic-source-${tag}`;
  const result = await archivePlot({
    dir,
    name,
    rows,
    config,
    png: overrides.png ?? payload.png,
    pdf: overrides.pdf ?? payload.pdf,
    source,
    workerPath: WORKER,
  });
  return { result, pngBytes: payload.pngBytes, pdfBytes: payload.pdfBytes, config, rows, source };
}

async function assertLayout(result, dir) {
  assert.deepEqual(Object.keys(result).sort(), ['config', 'pdf', 'png', 'script']);
  const stems = [];
  for (const [key, suffix] of Object.entries(SUFFIXES)) {
    assert.equal(typeof result[key], 'string');
    assert.ok(path.isAbsolute(result[key]), `${key} path must be absolute`);
    assert.equal(path.dirname(result[key]), dir);
    const base = path.basename(result[key]);
    assert.ok(base.endsWith(suffix), `${base} must end with ${suffix}`);
    stems.push(base.slice(0, -suffix.length));
    await fs.access(result[key]);
  }
  assert.equal(new Set(stems).size, 1, 'all four files must share one prefix');
  return stems[0];
}

test('archive keeps a safe original name and writes binary, JSON, and code-free script data', async () => {
  const dir = await makeFigureDir('basic');
  const config = syntheticConfig({
    title: 'Synthetic base',
    marker: 'DATA_MARKER_9f3a',
  });
  const rows = syntheticRows().map((row, index) =>
    index === 0 ? { ...row, marker: 'ROW_DATA_MARKER_9f3a' } : row,
  );
  const source = 'SOURCE_DATA_MARKER_9f3a';
  const name = 'Synthetic Figure DATA_MARKER_9f3a';
  const archived = await archiveSynthetic(dir, name, 'base', { config, rows, source });

  const stem = await assertLayout(archived.result, dir);
  assert.equal(stem, name, 'first archive should keep the safe original name');

  const pngBytes = await fs.readFile(archived.result.png);
  const pdfBytes = await fs.readFile(archived.result.pdf);
  assert.ok(pngBytes.equals(archived.pngBytes));
  assert.ok(pdfBytes.equals(archived.pdfBytes));

  const saved = JSON.parse(await fs.readFile(archived.result.config, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['config', 'rows', 'savedAt', 'source']);
  assert.deepEqual(saved.config, config);
  assert.deepEqual(saved.rows, rows);
  assert.equal(saved.source, source);
  assert.equal(typeof saved.savedAt, 'string');
  assert.equal(new Date(saved.savedAt).toISOString(), saved.savedAt);

  const script = await fs.readFile(archived.result.script, 'utf8');
  assert.match(script, /def draw\(spec\):/);
  assert.ok(script.includes('.plot.json'));
  assert.ok(!script.includes('sys.stdin'));
  assert.ok(!script.includes('sys.stdout.buffer.write'));
  assert.ok(!script.includes('DATA_MARKER_9f3a'), 'data must not be embedded in Python code');
});

test('sanitization removes separators and illegal characters, avoids reserved names, and bounds length', async () => {
  const dir = await makeFigureDir('sanitize');
  const names = [
    '../../etc/passwd',
    'a/b\\c',
    'bad<>:"|?*name',
    'CON',
    'con.txt',
    'NUL',
    'COM1',
    'LPT9',
    '  .name...  ',
    'x'.repeat(400),
    '.'.repeat(10),
    '',
  ];

  for (let index = 0; index < names.length; index += 1) {
    const archived = await archiveSynthetic(dir, names[index], `san-${index}`);
    const stem = await assertLayout(archived.result, dir);
    assert.ok(stem.length > 0);
    assert.ok(stem.length <= 120, `sanitized stem is too long: ${stem.length}`);
    assert.ok(stem.length + SUFFIXES.config.length <= 255);
    assert.doesNotMatch(stem, /[<>:"/\\|?*\u0000-\u001f]/);
    assert.doesNotMatch(stem, /^[\s.]/);
    assert.doesNotMatch(stem, /[\s.]$/);
    const head = stem.split('.')[0].replace(/[\s.]+$/u, '');
    assert.doesNotMatch(
      head,
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$|clock\$)$/i,
    );
  }
});

test('sequential and concurrent duplicate names keep history with distinct consistent prefixes', async () => {
  const dir = await makeFigureDir('sequential');
  const first = await archiveSynthetic(dir, 'Repeated Name', 'one');
  const firstStem = await assertLayout(first.result, dir);
  assert.equal(firstStem, 'Repeated Name');
  const firstFiles = {};
  for (const file of Object.values(first.result)) {
    firstFiles[file] = await fs.readFile(file);
  }

  const second = await archiveSynthetic(dir, 'Repeated Name', 'two');
  const secondStem = await assertLayout(second.result, dir);
  assert.notEqual(secondStem, firstStem);
  assert.ok(secondStem.startsWith(`${firstStem}-`));
  for (const file of Object.values(first.result)) {
    assert.ok((await fs.readFile(file)).equals(firstFiles[file]), 'history must not change');
  }
  const secondJson = JSON.parse(await fs.readFile(second.result.config, 'utf8'));
  assert.equal(secondJson.source, 'synthetic-source-two');

  const concurrentDir = await makeFigureDir('concurrent');
  const calls = Array.from({ length: 6 }, (_, index) =>
    archiveSynthetic(concurrentDir, 'Concurrent Plot', `c${index}`),
  );
  const archivedCalls = await Promise.all(calls);
  const stems = [];
  for (let index = 0; index < archivedCalls.length; index += 1) {
    const archived = archivedCalls[index];
    stems.push(await assertLayout(archived.result, concurrentDir));
    const saved = JSON.parse(await fs.readFile(archived.result.config, 'utf8'));
    assert.equal(saved.source, `synthetic-source-c${index}`);
    assert.ok((await fs.readFile(archived.result.png)).equals(archived.pngBytes));
    assert.ok((await fs.readFile(archived.result.pdf)).equals(archived.pdfBytes));
  }
  assert.equal(new Set(stems).size, 6, 'concurrent calls must allocate distinct prefixes');
  for (const stem of stems) assert.ok(stem.startsWith('Concurrent Plot'));
  const entries = await fs.readdir(concurrentDir);
  assert.equal(entries.length, 24);
});

test('existing archives survive collisions and failed attempts clean only newly created files', async () => {
  const dir = await makeFigureDir('cleanup');
  const jsonSentinel = path.join(dir, 'Blocked.plot.json');
  const sentinelText = '{"preexisting":true}\n';
  await fs.writeFile(jsonSentinel, sentinelText, 'utf8');

  const blocked = await archiveSynthetic(dir, 'Blocked', 'blocked');
  const blockedStem = await assertLayout(blocked.result, dir);
  assert.notEqual(blockedStem, 'Blocked');
  assert.ok(blockedStem.startsWith('Blocked-'));
  assert.equal(await fs.readFile(jsonSentinel, 'utf8'), sentinelText);
  const blockedEntries = (await fs.readdir(dir)).sort();
  const expectedBlocked = ['Blocked.plot.json', ...Object.values(blocked.result).map((p) => path.basename(p))].sort();
  assert.deepEqual(blockedEntries, expectedBlocked, 'partial files from the blocked slot must be cleaned');

  const pdfSentinel = path.join(dir, 'BlockedPdf.pdf');
  const pdfSentinelBytes = Buffer.from('existing-pdf-sentinel');
  await fs.writeFile(pdfSentinel, pdfSentinelBytes);
  const pdfBlocked = await archiveSynthetic(dir, 'BlockedPdf', 'blocked-pdf');
  const pdfBlockedStem = await assertLayout(pdfBlocked.result, dir);
  assert.notEqual(pdfBlockedStem, 'BlockedPdf');
  assert.ok(pdfBlockedStem.startsWith('BlockedPdf-'));
  assert.ok((await fs.readFile(pdfSentinel)).equals(pdfSentinelBytes));
  assert.ok(!(await fs.readdir(dir)).includes('BlockedPdf.png'));
  assert.ok(!(await fs.readdir(dir)).includes('BlockedPdf.plot.py'));

  const invalidDir = await makeFigureDir('invalid');
  const good = makePayload('valid');
  const base = {
    dir: invalidDir,
    name: 'Invalid',
    rows: syntheticRows(),
    config: syntheticConfig(),
    png: good.png,
    pdf: good.pdf,
    source: 'synthetic',
    workerPath: WORKER,
  };
  const failures = [
    [{ png: 'data:text/plain;base64,SGk=' }, /png/i],
    [{ png: 'data:image/png;base64,@@@' }, /png/i],
    [{ pdf: 'not-base64!' }, /pdf/i],
    [{ rows: [] }, /rows/i],
    [{ config: [] }, /config/i],
    [{ source: 42 }, /source/i],
    [{ workerPath: path.join(invalidDir, 'missing-plot.py') }, /ENOENT|no such file/i],
  ];
  for (const [change, pattern] of failures) {
    await assert.rejects(archivePlot({ ...base, ...change }), pattern);
    assert.deepEqual(await fs.readdir(invalidDir), []);
  }
});

test('generated Python script rerenders valid PNG and PDF beside the archive without overwriting', { timeout: 180000 }, async () => {
  const dir = await makeFigureDir('python');
  const archived = await archiveSynthetic(dir, 'Synthetic Verify', 'py');
  const originalStem = await assertLayout(archived.result, dir);
  const originalFiles = new Set(Object.values(archived.result).map((p) => path.basename(p)));
  const originals = new Map();
  for (const [name, file] of Object.entries({
    png: archived.result.png,
    pdf: archived.result.pdf,
    config: archived.result.config,
    script: archived.result.script,
  })) {
    originals.set(name, await fs.readFile(file));
  }

  const python = process.env.PYTHON || 'python';
  const pythonTemp = path.join(workspace, 'python-temp');
  const mplConfig = path.join(workspace, 'python-mplconfig');
  await fs.mkdir(pythonTemp, { recursive: true });
  await fs.mkdir(mplConfig, { recursive: true });
  const childEnv = {
    PATH: process.env.PATH || '',
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    SystemRoot: process.env.SystemRoot || '',
    WINDIR: process.env.WINDIR || '',
    TEMP: pythonTemp,
    TMP: pythonTemp,
    MPLCONFIGDIR: mplConfig,
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    OMP_NUM_THREADS: '1',
    OPENBLAS_NUM_THREADS: '1',
  };

  function runScript(scriptPath) {
    const errPath = path.join(pythonTemp, 'python-stderr.txt');
    const errFd = fsSync.openSync(errPath, 'w');
    let run;
    try {
      run = spawnSync(python, [scriptPath], {
        cwd: workspace,
        env: childEnv,
        stdio: ['ignore', 'ignore', errFd],
        timeout: 170000,
        windowsHide: true,
      });
    } finally {
      fsSync.closeSync(errFd);
    }
    if (run.error) assert.fail(`Python spawn failed: ${run.error.message}`);
    if (run.status !== 0) {
      const stderr = fsSync.readFileSync(errPath, 'utf8');
      assert.fail(`Python exited with status ${run.status}: ${stderr.trim()}`);
    }
  }

  async function assertOriginalsUnchanged() {
    for (const [name, bytes] of originals) {
      const file = archived.result[name];
      assert.ok((await fs.readFile(file)).equals(bytes), `original ${name} was modified`);
    }
  }

  async function assertRenderedPair(pngName, pdfName, prefix) {
    assert.ok(pngName && pdfName, 'expected one new PNG and one new PDF');
    assert.equal(pngName.slice(0, -4), pdfName.slice(0, -4));
    assert.ok(pngName.startsWith(prefix));
    const png = await fs.readFile(path.join(dir, pngName));
    const pdf = await fs.readFile(path.join(dir, pdfName));
    assert.ok(png.subarray(0, 8).equals(PNG_MAGIC), 'new PNG must have a PNG signature');
    assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(png.length > 100 && pdf.length > 100);
  }

  runScript(archived.result.script);
  const list1 = await fs.readdir(dir);
  const added1 = list1.filter((name) => !originalFiles.has(name));
  assert.equal(added1.length, 2);
  const png1 = added1.find((name) => name.endsWith('.png'));
  const pdf1 = added1.find((name) => name.endsWith('.pdf'));
  await assertRenderedPair(png1, pdf1, originalStem);
  await assertOriginalsUnchanged();
  const firstRerenderPng = await fs.readFile(path.join(dir, png1));
  const firstRerenderPdf = await fs.readFile(path.join(dir, pdf1));

  runScript(archived.result.script);
  const list2 = await fs.readdir(dir);
  const added2 = list2.filter((name) => !list1.includes(name));
  assert.equal(added2.length, 2);
  const png2 = added2.find((name) => name.endsWith('.png'));
  const pdf2 = added2.find((name) => name.endsWith('.pdf'));
  await assertRenderedPair(png2, pdf2, originalStem);
  assert.notEqual(png2, png1);
  assert.ok((await fs.readFile(path.join(dir, png1))).equals(firstRerenderPng));
  assert.ok((await fs.readFile(path.join(dir, pdf1))).equals(firstRerenderPdf));
  await assertOriginalsUnchanged();
  assert.equal(list2.length, 8);
});

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const Module = require('node:module')
const { Readable } = require('node:stream')
const { createHash } = require('node:crypto')

const sha = (value) => createHash('sha256').update(value).digest('hex')
const REMOTE = 'tester@mock:22'
const REMOTE_ROOT = '/srv/project/task'
const desktop = path.join(__dirname, '..', 'desktop')

const originalLoad = Module._load
let workspace
try {
  Module._load = function (request, parent, isMain) {
    if (request === 'ssh2') return { Client: class Client {} }
    if (request === './domain.mjs' && parent && /workspace\.cjs$/.test(parent.filename || ''))
      return { parseRuns: () => [] }
    return originalLoad.call(this, request, parent, isMain)
  }
  workspace = require(path.join(desktop, 'workspace.cjs'))
} finally {
  Module._load = originalLoad
}
const mirror = require(path.join(desktop, 'mirror.cjs'))

async function setup() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'evident-mirror-'))
  const remoteDir = path.join(base, 'remote')
  const mirrorRoot = path.join(base, 'mirrors')
  const prefs = new Map([['mirrorRoot', mirrorRoot]])
  const writes = []
  const store = {
    pref(key, value) {
      if (value !== undefined) {
        writes.push([key, value])
        prefs.set(key, value)
      }
      return prefs.get(key)
    },
  }
  await fsp.mkdir(remoteDir, { recursive: true })
  const ctx = { base, remoteDir, mirrorRoot, store, writes, sessions: [] }
  return ctx
}

async function cleanup(ctx) {
  for (const id of ctx.sessions) workspace.sessions.delete(id)
  async function stripLinks(dir) {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name)
      if (ent.isSymbolicLink()) {
        try {
          await fsp.rmdir(abs)
        } catch {
          await fsp.unlink(abs).catch(() => {})
        }
      } else if (ent.isDirectory()) await stripLinks(abs)
    }
  }
  await stripLinks(ctx.base)
  await fsp.rm(ctx.base, { recursive: true, force: true })
}

async function writeRemote(ctx, rel, data) {
  const file = path.join(ctx.remoteDir, ...rel.split('/'))
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, data)
  return file
}

function install(ctx, projectId, sftp) {
  ctx.sessions.push(projectId)
  workspace.sessions.set(projectId, {
    name: REMOTE,
    sftp,
    client: { end() {} },
  })
  return projectId
}

function makeSftp(remoteDir, options = {}) {
  const calls = { readFile: [], createReadStream: [] }
  const toLocal = (input) => {
    const normalized = path.posix.normalize(String(input))
    const rel = path.posix.relative(REMOTE_ROOT, normalized)
    if (rel === '') return remoteDir
    if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
      const err = Error('no such file')
      err.code = 2
      throw err
    }
    return path.join(remoteDir, ...rel.split('/'))
  }
  const override = (kind, normalized) =>
    options[kind] && Object.prototype.hasOwnProperty.call(options[kind], normalized)
  return {
    calls,
    realpath(input, cb) {
      try {
        const normalized = path.posix.normalize(String(input))
        if (override('realpath', normalized)) {
          const value = options.realpath[normalized]
          if (value instanceof Error) return cb(value)
          return cb(null, value)
        }
        fs.stat(toLocal(normalized), (err) => (err ? cb(err) : cb(null, normalized)))
      } catch (e) {
        cb(e)
      }
    },
    readdir(input, cb) {
      try {
        const dir = toLocal(input)
        fs.readdir(dir, (err, names) => {
          if (err) return cb(err)
          const entries = []
          for (const name of names) {
            let st
            try {
              st = fs.lstatSync(path.join(dir, name))
            } catch {
              continue
            }
            entries.push({ filename: name, attrs: st })
          }
          cb(null, entries)
        })
      } catch (e) {
        cb(e)
      }
    },
    stat(input, cb) {
      try {
        fs.stat(toLocal(input), cb)
      } catch (e) {
        cb(e)
      }
    },
    lstat(input, cb) {
      try {
        fs.lstat(toLocal(input), cb)
      } catch (e) {
        cb(e)
      }
    },
    readFile(input, cb) {
      calls.readFile.push(input)
      try {
        fs.readFile(toLocal(input), cb)
      } catch (e) {
        cb(e)
      }
    },
    createReadStream(input, opts) {
      calls.createReadStream.push(input)
      const normalized = path.posix.normalize(String(input))
      if (options.truncate && options.truncate.has(normalized))
        return Readable.from([Buffer.from('truncated')])
      return fs.createReadStream(toLocal(normalized), opts)
    },
  }
}

async function listFiles(dir) {
  const out = []
  async function walk(abs, rel) {
    let entries
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const nextRel = rel ? rel + '/' + ent.name : ent.name
      const nextAbs = path.join(abs, ent.name)
      if (ent.isDirectory()) await walk(nextAbs, nextRel)
      else out.push(nextRel)
    }
  }
  await walk(dir, '')
  return out
}

function hasPartial(files) {
  return files.some((f) => f.includes('.evident-') && f.endsWith('.partial'))
}

test('syncMirror keeps first content, versions updates and handles rollback', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-version'
  const sftp = makeSftp(ctx.remoteDir)
  install(ctx, pid, sftp)
  const taskText1 = '# Task\nstatus: running\n- [x] one\n- [ ] two\n'
  const taskText2 = '# Task\nstatus: done\n- [x] one\n- [x] two\n'
  await writeRemote(ctx, 'TASK.md', taskText1)
  await writeRemote(ctx, 'results/a.csv', 'v1\n')
  let task = { id: 'task-1', title: 'T', path: REMOTE_ROOT, remote: REMOTE }

  const first = await mirror.syncMirror(ctx.store, pid, task)
  assert.equal(first.mirror, path.join(ctx.mirrorRoot, pid, task.id))
  assert.equal(ctx.writes.length, 0)
  assert.deepEqual(
    first.copied.map((p) => path.relative(first.mirror, p).split(path.sep).join('/')).sort(),
    ['TASK.md', 'results/a.csv'],
  )
  assert.deepEqual(
    first.mirrorFiles.find((e) => e.relative === 'results/a.csv'),
    { relative: 'results/a.csv', stored: 'results/a.csv', hash: sha('v1\n') },
  )
  assert.equal(await fsp.readFile(path.join(first.mirror, 'results', 'a.csv'), 'utf8'), 'v1\n')
  assert.equal(first.summary.results, 1)
  assert.equal(first.summary.offline, false)
  assert.equal(await fsp.readFile(path.join(first.mirror, 'results', 'a.csv'), 'utf8'), 'v1\n')
  assert.deepEqual(first.summary.items.find((x) => x.relative === 'results/a.csv').sourcePath,
    REMOTE_ROOT + '/results/a.csv')
  task = { ...task, mirror: first.mirror, mirrorFiles: first.mirrorFiles }

  const repeat = await mirror.syncMirror(ctx.store, pid, task)
  assert.deepEqual(repeat.copied, [])
  assert.deepEqual(repeat.mirrorFiles, first.mirrorFiles)
  assert.equal(ctx.writes.length, 0)
  const filesAfterFirst = (await listFiles(first.mirror)).sort()
  assert.equal(hasPartial(filesAfterFirst), false)

  await writeRemote(ctx, 'TASK.md', taskText2)
  await writeRemote(ctx, 'results/a.csv', 'v2\n')
  const updated = await mirror.syncMirror(ctx.store, pid, task)
  const csvV2 = updated.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.equal(csvV2.hash, sha('v2\n'))
  assert.notEqual(csvV2.stored, 'results/a.csv')
  assert.ok(csvV2.stored.startsWith('.evident/versions/'))
  assert.ok(csvV2.stored.includes(sha('v2\n')))
  assert.ok(csvV2.stored.endsWith('/results/a.csv'))
  assert.equal(await fsp.readFile(path.join(first.mirror, 'results', 'a.csv'), 'utf8'), 'v1\n')
  assert.equal(await fsp.readFile(path.join(first.mirror, ...csvV2.stored.split('/')), 'utf8'), 'v2\n')
  const hiddenV2 = path.join(first.mirror, ...csvV2.stored.split('/'))
  assert.ok(updated.copied.includes(hiddenV2))
  const taskSpec = updated.mirrorFiles.find((e) => e.relative === 'TASK.md')
  assert.ok(taskSpec.stored.startsWith('.evident/versions/'))
  assert.equal(await fsp.readFile(path.join(first.mirror, 'TASK.md'), 'utf8'), taskText1)
  assert.equal(await fsp.readFile(path.join(first.mirror, ...taskSpec.stored.split('/')), 'utf8'), taskText2)
  task = { ...task, mirrorFiles: updated.mirrorFiles }

  const filesAfterUpdate = (await listFiles(first.mirror)).sort()
  const repeatUpdated = await mirror.syncMirror(ctx.store, pid, task)
  assert.deepEqual(repeatUpdated.copied, [])
  assert.deepEqual(repeatUpdated.mirrorFiles, updated.mirrorFiles)
  assert.deepEqual((await listFiles(first.mirror)).sort(), filesAfterUpdate)

  await writeRemote(ctx, 'results/a.csv', 'v1\n')
  const rolledBack = await mirror.syncMirror(ctx.store, pid, task)
  const csvRollback = rolledBack.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.equal(csvRollback.stored, 'results/a.csv')
  assert.equal(csvRollback.hash, sha('v1\n'))
  assert.deepEqual(rolledBack.copied, [])
  assert.deepEqual((await listFiles(first.mirror)).sort(), filesAfterUpdate)
  task = { ...task, mirrorFiles: rolledBack.mirrorFiles }

  await writeRemote(ctx, 'results/a.csv', 'v2\n')
  const backToHidden = await mirror.syncMirror(ctx.store, pid, task)
  const csvV2Again = backToHidden.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.equal(csvV2Again.stored, csvV2.stored)
  assert.deepEqual(backToHidden.copied, [])
  assert.deepEqual((await listFiles(first.mirror)).sort(), filesAfterUpdate)
  task = { ...task, mirrorFiles: backToHidden.mirrorFiles }

  await writeRemote(ctx, 'results/a.csv', 'v3\n')
  const v3Result = await mirror.syncMirror(ctx.store, pid, task)
  const csvV3 = v3Result.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.ok(csvV3.stored.startsWith('.evident/versions/'))
  assert.notEqual(csvV3.stored, csvV2.stored)
  if (!v3Result.copied.length) assert.fail('v3 should have been copied')
  assert.equal(await fsp.readFile(path.join(first.mirror, 'results', 'a.csv'), 'utf8'), 'v1\n')
  task = { ...task, mirrorFiles: v3Result.mirrorFiles }
  const filesAfterV3 = (await listFiles(first.mirror)).sort()

  await writeRemote(ctx, 'results/a.csv', 'v2\n')
  const rollbackHidden = await mirror.syncMirror(ctx.store, pid, task)
  const csvBack = rollbackHidden.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.equal(csvBack.stored, csvV2.stored)
  assert.deepEqual(rollbackHidden.copied, [])
  assert.deepEqual((await listFiles(first.mirror)).sort(), filesAfterV3)
})

test('legacy mirror without index stays compatible and offline inspect shows latest task spec', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-legacy'
  const sftp = makeSftp(ctx.remoteDir)
  install(ctx, pid, sftp)
  const legacy = path.join(ctx.base, 'legacy-mirror')
  await fsp.mkdir(path.join(legacy, 'results'), { recursive: true })
  await fsp.writeFile(path.join(legacy, 'TASK.md'), '# Old Task\nstatus: running\n')
  await fsp.writeFile(path.join(legacy, 'results', 'a.csv'), 'v1\n')
  await fsp.writeFile(path.join(legacy, 'results', 'old.csv'), 'old\n')
  await writeRemote(ctx, 'TASK.md', '# New Task\nstatus: done\n- [x] ok\n')
  await writeRemote(ctx, 'results/a.csv', 'v1\n')
  await writeRemote(ctx, 'results/old.csv', 'new\n')
  let task = { id: 'legacy-1', title: 'Legacy', path: REMOTE_ROOT, remote: REMOTE, mirror: legacy }

  const synced = await mirror.syncMirror(ctx.store, pid, task)
  const aEntry = synced.mirrorFiles.find((e) => e.relative === 'results/a.csv')
  assert.deepEqual(aEntry, { relative: 'results/a.csv', stored: 'results/a.csv', hash: sha('v1\n') })
  const oldEntry = synced.mirrorFiles.find((e) => e.relative === 'results/old.csv')
  const specEntry = synced.mirrorFiles.find((e) => e.relative === 'TASK.md')
  assert.ok(oldEntry.stored.startsWith('.evident/versions/'))
  assert.ok(specEntry.stored.startsWith('.evident/versions/'))
  assert.equal(await fsp.readFile(path.join(legacy, 'results', 'old.csv'), 'utf8'), 'old\n')
  assert.equal(await fsp.readFile(path.join(legacy, ...oldEntry.stored.split('/')), 'utf8'), 'new\n')
  assert.deepEqual(
    synced.copied.slice().sort(),
    [
      path.join(legacy, ...specEntry.stored.split('/')),
      path.join(legacy, ...oldEntry.stored.split('/')),
    ].sort(),
  )
  task = { ...task, mirrorFiles: synced.mirrorFiles }

  workspace.sessions.delete(pid)
  const offline = await mirror.inspectTask(task, pid)
  assert.equal(offline.offline, true)
  assert.match(offline.task, /# New Task/)
  assert.equal(offline.status, 'done')
  assert.equal(offline.finished, true)
  assert.equal(offline.done, 1)
  assert.equal(offline.total, 1)
  assert.equal(offline.results, 2)
  const specItem = offline.items.find((x) => x.relative === 'TASK.md')
  assert.equal(specItem.remote, '')
  assert.equal(specItem.sourcePath, REMOTE_ROOT + '/TASK.md')
  assert.ok(specItem.path.startsWith(legacy))
  assert.ok(specItem.path.endsWith('TASK.md'))
  assert.match(await fsp.readFile(specItem.path, 'utf8'), /# New Task/)
  assert.equal(await workspace.access('', pid).read(specItem.path, 1024 * 1024), offline.task)
  const relItem = offline.items.find((x) => x.relative === 'results/a.csv')
  assert.equal(relItem.path, path.join(legacy, 'results', 'a.csv'))
  assert.equal(relItem.sourcePath, REMOTE_ROOT + '/results/a.csv')
  assert.equal(mirror.resultSource(task, relItem.path), REMOTE_ROOT + '/results/a.csv')
  assert.equal(mirror.resultSource(task, specItem.path), REMOTE_ROOT + '/TASK.md')

  const legacyOnly = path.join(ctx.base, 'legacy-only')
  await fsp.mkdir(path.join(legacyOnly, 'results'), { recursive: true })
  await fsp.mkdir(path.join(legacyOnly, 'figures'), { recursive: true })
  await fsp.writeFile(path.join(legacyOnly, 'TASK.md'), '# Legacy\n- [x] a\n')
  await fsp.writeFile(path.join(legacyOnly, 'results', 'b.csv'), 'b\n')
  await fsp.writeFile(path.join(legacyOnly, 'figures', 'f.png'), Buffer.from('png'))
  const oldTask = { id: 'legacy-2', path: REMOTE_ROOT, remote: REMOTE, mirror: legacyOnly }
  const oldInspect = await mirror.inspectTask(oldTask, pid)
  assert.equal(oldInspect.offline, true)
  assert.match(oldInspect.task, /# Legacy/)
  assert.equal(oldInspect.finished, true)
  assert.equal(oldInspect.results, 1)
  assert.equal(oldInspect.figures, 1)
  const oldItem = oldInspect.items.find((x) => x.relative === 'results/b.csv')
  assert.equal(oldItem.path, path.join(legacyOnly, 'results', 'b.csv'))
  assert.equal(mirror.resultSource(oldTask, oldItem.path), REMOTE_ROOT + '/results/b.csv')
})

test('online inspectTask merges local figures and analysis artifacts and excludes plot config from results', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-online'
  const sftp = makeSftp(ctx.remoteDir)
  install(ctx, pid, sftp)
  await writeRemote(ctx, 'TASK.md', '# Online\nstatus: running\n')
  await writeRemote(ctx, 'results/a.csv', '1\n')
  await writeRemote(ctx, 'figures/remote.png', Buffer.from('remote'))
  await writeRemote(ctx, 'figures/remote.plot.json', '{"config":{}}')
  const localMirror = path.join(ctx.base, 'online-mirror')
  await fsp.mkdir(path.join(localMirror, 'figures'), { recursive: true })
  await fsp.mkdir(path.join(localMirror, 'analysis'), { recursive: true })
  await fsp.writeFile(path.join(localMirror, 'figures', 'local.png'), Buffer.from('local'))
  await fsp.writeFile(path.join(localMirror, 'figures', 'local.plot.json'), '{"a":1}')
  await fsp.writeFile(path.join(localMirror, 'analysis', 'report.md'), '# Report\n')
  const task = { id: 'online-1', path: REMOTE_ROOT, remote: REMOTE, mirror: localMirror }

  const online = await mirror.inspectTask(task, pid)
  assert.equal(online.offline, false)
  assert.match(online.task, /# Online/)
  assert.equal(online.results, 1)
  assert.equal(online.figures, 2)
  assert.equal(online.reports, 1)
  const remoteItem = online.items.find((x) => x.relative === 'results/a.csv')
  assert.equal(remoteItem.remote, REMOTE)
  assert.equal(remoteItem.path, REMOTE_ROOT + '/results/a.csv')
  assert.equal(remoteItem.sourcePath, REMOTE_ROOT + '/results/a.csv')
  const localFigure = online.items.find((x) => x.relative === 'figures/local.png')
  assert.equal(localFigure.remote, '')
  assert.equal(localFigure.path, path.join(localMirror, 'figures', 'local.png'))
  assert.equal(localFigure.sourcePath, REMOTE_ROOT + '/figures/local.png')
  const localReport = online.items.find((x) => x.relative === 'analysis/report.md')
  assert.equal(localReport.remote, '')
  assert.equal(localReport.sourcePath, REMOTE_ROOT + '/analysis/report.md')
  assert.ok(online.items.some((x) => x.relative === 'figures/remote.plot.json'))
  assert.ok(online.items.some((x) => x.relative === 'figures/local.plot.json'))
  assert.equal(mirror.resultSource(task, localFigure.path), REMOTE_ROOT + '/figures/local.png')

  const synced = await mirror.syncMirror(ctx.store, pid, task)
  assert.equal(synced.summary.results, 1)
  assert.ok(synced.summary.items.some((x) => x.relative === 'figures/remote.plot.json'))
  assert.ok(synced.mirrorFiles.some((e) => e.relative === 'figures/remote.plot.json'))
  assert.ok(await fsp.stat(path.join(localMirror, 'figures', 'local.png')))
})

test('local inspectTask reports relative/sourcePath and excludes plot config from results', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const root = path.join(ctx.base, 'local-task')
  await fsp.mkdir(path.join(root, 'results'), { recursive: true })
  await fsp.mkdir(path.join(root, 'figures'), { recursive: true })
  await fsp.mkdir(path.join(root, 'analysis'), { recursive: true })
  await fsp.writeFile(path.join(root, 'TASK.md'), '# Local\nstatus: done\n- [x] done\n')
  await fsp.writeFile(path.join(root, 'results', 'a.csv'), '1,2\n')
  await fsp.writeFile(path.join(root, 'figures', 'f.png'), Buffer.from('png'))
  await fsp.writeFile(path.join(root, 'figures', 'f.plot.json'), '{"config":{}}')
  await fsp.writeFile(path.join(root, 'analysis', 'r.md'), '# R\n')
  const task = { id: 'local-1', path: root, remote: '' }
  const summary = await mirror.inspectTask(task, 'p-local')
  assert.equal(summary.offline, false)
  assert.match(summary.task, /# Local/)
  assert.equal(summary.finished, true)
  assert.equal(summary.results, 1)
  assert.equal(summary.figures, 1)
  assert.equal(summary.reports, 1)
  for (const item of summary.items) {
    assert.equal(item.remote, '')
    assert.ok(!item.relative.includes('\\'))
    assert.equal(item.relative, path.relative(root, item.path).split(path.sep).join('/'))
    assert.equal(item.sourcePath, item.path)
  }
  assert.ok(summary.items.some((x) => x.relative === 'figures/f.plot.json'))
  const csv = path.join(root, 'results', 'a.csv')
  assert.equal(mirror.resultSource(task, csv), csv)
})

test('resultSource validates index entries and maps mirror files safely', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const mirrorDir = path.join(ctx.base, 'rs-mirror')
  const digest = sha('new')
  const hiddenRel = '.evident/versions/' + digest + '/results/a.csv'
  await fsp.mkdir(path.join(mirrorDir, 'results'), { recursive: true })
  await fsp.mkdir(path.dirname(path.join(mirrorDir, ...hiddenRel.split('/'))), { recursive: true })
  await fsp.mkdir(path.join(mirrorDir, '.evident', 'versions', 'unknown'), { recursive: true })
  const original = path.join(mirrorDir, 'results', 'a.csv')
  const hidden = path.join(mirrorDir, ...hiddenRel.split('/'))
  const legacy = path.join(mirrorDir, 'results', 'legacy.csv')
  const unknownHidden = path.join(mirrorDir, '.evident', 'versions', 'unknown', 'x.csv')
  const outside = path.join(ctx.base, 'outside.csv')
  for (const [file, data] of [
    [original, 'orig'],
    [hidden, 'new'],
    [legacy, 'legacy'],
    [unknownHidden, 'x'],
    [outside, 'out'],
  ])
    await fsp.writeFile(file, data)
  const task = {
    id: 'rs-1',
    path: REMOTE_ROOT + '/',
    remote: REMOTE,
    mirror: mirrorDir,
    mirrorFiles: [
      { relative: '../evil.csv', stored: 'results/a.csv', hash: 'x' },
      { relative: '/abs.csv', stored: 'results/a.csv', hash: 'x' },
      { relative: 'results/b.csv', stored: '../../outside.csv', hash: 'x' },
      { relative: 'results/a.csv', stored: hiddenRel, hash: digest },
    ],
  }
  assert.equal(mirror.resultSource(task, original), REMOTE_ROOT + '/results/a.csv')
  assert.equal(mirror.resultSource(task, hidden), REMOTE_ROOT + '/results/a.csv')
  assert.equal(mirror.resultSource(task, legacy), REMOTE_ROOT + '/results/legacy.csv')
  assert.equal(mirror.resultSource(task, unknownHidden), unknownHidden)
  assert.equal(mirror.resultSource(task, outside), outside)
  assert.equal(mirror.resultSource({ ...task, remote: '' }, hidden), hidden)
  const tampered = {
    ...task,
    mirrorFiles: [{ relative: '../escape.csv', stored: 'results/evil.csv', hash: 'x' }],
  }
  assert.equal(
    mirror.resultSource(tampered, path.join(mirrorDir, 'results', 'evil.csv')),
    REMOTE_ROOT + '/results/evil.csv',
  )
})

test('syncMirror rejects illegal names, remote realpath escapes and unsafe paths', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-security'
  await writeRemote(ctx, 'results/badname.csv', 'x')
  const baseSftp = makeSftp(ctx.remoteDir)
  const sftp = {
    ...baseSftp,
    readdir(input, cb) {
      const normalized = path.posix.normalize(String(input))
      if (normalized !== REMOTE_ROOT + '/results') return baseSftp.readdir(input, cb)
      baseSftp.readdir(input, (err, entries) => {
        if (err) return cb(err)
        cb(
          null,
          entries.map((e) =>
            e.filename === 'badname.csv' ? { ...e, filename: 'bad:name.csv' } : e,
          ),
        )
      })
    },
  }
  install(ctx, pid, sftp)
  const task = { id: 'sec-1', path: REMOTE_ROOT, remote: REMOTE }
  await assert.rejects(() => mirror.syncMirror(ctx.store, pid, task), /Windows|非法|名称/)
  const mirrorDir = path.join(ctx.mirrorRoot, pid, task.id)
  assert.equal(hasPartial(await listFiles(mirrorDir)), false)
  assert.equal(fs.existsSync(path.join(mirrorDir, 'results', 'bad:name.csv')), false)

  await fsp.rm(path.join(ctx.remoteDir, 'results', 'badname.csv'))
  await assert.rejects(
    () => mirror.syncMirror(ctx.store, pid, { ...task, path: 'relative/task' }),
    /绝对路径/,
  )
  await assert.rejects(
    () => mirror.syncMirror(ctx.store, pid, { ...task, path: path.join(ctx.base, 'local') }),
    /绝对路径/,
  )
  await assert.rejects(
    () => mirror.syncMirror(ctx.store, pid, { ...task, id: '../../escape' }),
    /Windows|非法|名称/,
  )
  assert.equal(fs.existsSync(path.join(ctx.mirrorRoot, '..', 'escape')), false)
  await assert.rejects(
    () => mirror.syncMirror(ctx.store, pid, { ...task, mirror: 'relative-mirror' }),
    /绝对路径/,
  )

  await writeRemote(ctx, 'results/escape.csv', 'secret')
  const escapePath = REMOTE_ROOT + '/results/escape.csv'
  const evilSftp = makeSftp(ctx.remoteDir, {
    realpath: { [escapePath]: '/outside/secret.csv' },
  })
  install(ctx, pid, evilSftp)
  await assert.rejects(() => mirror.syncMirror(ctx.store, pid, task), /越界/)
  assert.equal(fs.existsSync(path.join(mirrorDir, 'results', 'escape.csv')), false)
  assert.equal(hasPartial(await listFiles(mirrorDir)), false)
})

test('syncMirror refuses directory symlinks/junctions and cleans temp files on failure', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-links'
  const sftp = makeSftp(ctx.remoteDir)
  install(ctx, pid, sftp)
  await writeRemote(ctx, 'TASK.md', '# Link\n')
  await writeRemote(ctx, 'results/a.csv', 'a\n')
  const mirrorDir = path.join(ctx.base, 'junction-mirror')
  const outsideDir = path.join(ctx.base, 'outside-target')
  await fsp.mkdir(mirrorDir, { recursive: true })
  await fsp.mkdir(outsideDir, { recursive: true })
  await fsp.symlink(outsideDir, path.join(mirrorDir, 'results'), 'junction')
  const task = { id: 'link-1', path: REMOTE_ROOT, remote: REMOTE, mirror: mirrorDir }
  await assert.rejects(() => mirror.syncMirror(ctx.store, pid, task), /软链接|联接/)
  assert.equal(fs.existsSync(path.join(outsideDir, 'a.csv')), false)
  await fsp.writeFile(path.join(outsideDir, 'secret.csv'), 'secret')
  workspace.sessions.delete(pid)
  const linkedOffline = await mirror.inspectTask(task, pid)
  assert.equal(linkedOffline.offline, true)
  assert.equal(linkedOffline.items.some((x) => x.relative.startsWith('results/')), false)

  await writeRemote(ctx, 'results/trunc.csv', 'x'.repeat(200))
  const truncMirror = path.join(ctx.base, 'trunc-mirror')
  const truncSftp = makeSftp(ctx.remoteDir, {
    truncate: new Set([REMOTE_ROOT + '/results/trunc.csv']),
  })
  install(ctx, pid, truncSftp)
  const truncTask = { id: 'trunc-1', path: REMOTE_ROOT, remote: REMOTE, mirror: truncMirror }
  await assert.rejects(() => mirror.syncMirror(ctx.store, pid, truncTask), /大小|校验/)
  const files = await listFiles(truncMirror)
  assert.equal(hasPartial(files), false)
  assert.equal(files.includes('results/trunc.csv'), false)
})

test('syncMirror streams large files without readFile buffering', async (t) => {
  const ctx = await setup()
  t.after(() => cleanup(ctx))
  const pid = 'p-stream'
  const sftp = makeSftp(ctx.remoteDir)
  install(ctx, pid, sftp)
  await writeRemote(ctx, 'TASK.md', '# Stream\n')
  const large = Buffer.alloc(1024 * 1024 + 123, 97)
  await writeRemote(ctx, 'results/large.csv', large)
  const mirrorDir = path.join(ctx.base, 'stream-mirror')
  const task = { id: 'stream-1', path: REMOTE_ROOT, remote: REMOTE, mirror: mirrorDir }
  const result = await mirror.syncMirror(ctx.store, pid, task)
  assert.equal(sftp.calls.readFile.some((p) => p.endsWith('/results/large.csv')), false)
  assert.equal(sftp.calls.createReadStream.some((p) => p.endsWith('/results/large.csv')), true)
  const entry = result.mirrorFiles.find((e) => e.relative === 'results/large.csv')
  assert.equal(entry.hash, sha(large))
  assert.ok(result.copied.includes(path.join(mirrorDir, 'results', 'large.csv')))
  const written = await fsp.readFile(path.join(mirrorDir, 'results', 'large.csv'))
  assert.equal(written.length, large.length)
  assert.equal(sha(written), sha(large))
  assert.equal(hasPartial(await listFiles(mirrorDir)), false)
})

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { inspect, access } = require('./workspace.cjs')
const { parseRuns } = require('./domain.mjs')

const watchers = new Map()
const timers = new Map()
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const stamp = () => new Date().toISOString().replace(/[.:]/g, '-')

function notify(win, id) {
  if (win && !win.isDestroyed()) win.webContents.send('update', id)
}

function localRoot(task) {
  if (!task) return ''
  if (task.remote) return task.mirror || ''
  return task.path || ''
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true })
}

async function writeFresh(file, data) {
  await ensureDir(path.dirname(file))
  try {
    await fsp.writeFile(file, data, { flag: 'wx' })
    return file
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const parsed = path.parse(file)
    const next = path.join(parsed.dir, parsed.name + '-' + stamp() + parsed.ext)
    await fsp.writeFile(next, data, { flag: 'wx' })
    return next
  }
}

async function hashFile(file) {
  const buf = await fsp.readFile(file)
  return { hash: sha(buf), size: buf.length, mtime: (await fsp.stat(file)).mtime.toISOString() }
}

function looksLikeExperiment(entries) {
  const names = entries.map((e) => e.name)
  return (
    names.some((n) => /^(task|任务|任务说明|plan)\.md$/i.test(n)) ||
    names.some((n) => /\.py$/i.test(n)) ||
    names.some((n) => /\.(csv|tsv|jsonl?)$/i.test(n)) ||
    entries.some((e) => e.dir && /^(results?|analysis|figures?|logs?)$/i.test(e.name))
  )
}

async function scanRoot(root, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 400
  const depth = Number.isFinite(options.depth) && options.depth > 0 ? Math.floor(options.depth) : 1
  const found = []
  const seen = new Set()
  let skipped = 0
  const skipPattern = /^(node_modules|__pycache__|\.|venv)/
  const push = (item) => {
    if (seen.has(item.path)) return
    seen.add(item.path)
    found.push(item)
  }
  const reasonOf = (entries) =>
    entries.find((e) => /^(task|任务|任务说明|plan)\.md$/i.test(e.name))?.name ||
    entries.find((e) => /\.py$/i.test(e.name))?.name ||
    entries.find((e) => /\.(csv|tsv|jsonl?)$/i.test(e.name))?.name ||
    entries.find((e) => e.dir && /^(results?|analysis|figures?|logs?)$/i.test(e.name))?.name

  const dirents = await fsp.readdir(root, { withFileTypes: true })
  const self = dirents
    .filter((d) => d.isFile() || d.isDirectory())
    .map((d) => ({ name: d.name, dir: d.isDirectory() }))
  if (looksLikeExperiment(self)) {
    push({ name: path.basename(root), path: root, reason: '项目根目录符合实验约定' })
  }

  const readEntries = async (full) => {
    try {
      return (await fsp.readdir(full, { withFileTypes: true })).map((d) => ({
        name: d.name,
        dir: d.isDirectory(),
      }))
    } catch {
      skipped++
      return null
    }
  }

  const subdirs = (entries) =>
    entries
      .filter((e) => e.dir && !skipPattern.test(e.name))
      .slice(0, limit)
      .map((e) => e.name)

  for (const name of subdirs(self)) {
    const full = path.join(root, name)
    const entries = await readEntries(full)
    if (!entries) continue
    if (looksLikeExperiment(entries)) {
      push({ name, path: full, reason: reasonOf(entries) })
      continue
    }
    if (depth < 2) continue
    for (const childName of subdirs(entries)) {
      const childFull = path.join(full, childName)
      const childEntries = await readEntries(childFull)
      if (!childEntries) continue
      if (looksLikeExperiment(childEntries)) {
        push({ name: childName, path: childFull, reason: reasonOf(childEntries) })
      }
    }
  }
  return { found, skipped }
}

function stopWatch(id) {
  const current = watchers.get(id)
  if (!current) return
  for (const w of current.handles) {
    try {
      w.close()
    } catch {}
  }
  watchers.delete(id)
}

function watchProject(store, id, win) {
  stopWatch(id)
  const project = store.get(id)
  const roots = new Set([...(project.watchRoots || [])])
  for (const task of project.tasks || []) {
    if (!task.remote && task.path) roots.add(task.path)
    if (task.mirror) roots.add(task.mirror)
  }
  const handles = []
  let timer
  const ping = () => {
    clearTimeout(timer)
    timer = setTimeout(() => notify(win, id), 400)
  }
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue
    try {
      handles.push(fs.watch(root, { recursive: true }, ping))
    } catch {
      try {
        handles.push(fs.watch(root, ping))
      } catch {}
    }
  }
  watchers.set(id, { handles, ping })
}

async function fingerprintResults(task, projectId) {
  const files = []
  const root = localRoot(task)
  if (!root || task.remote) {
    const summary = await inspect(task.path, task.remote, projectId)
    for (const item of summary.items.filter((f) => /\.(csv|tsv|jsonl?)$/i.test(f.name))) {
      files.push({ path: item.path, name: item.name, size: item.size })
    }
    return files
  }
  const summary = await inspect(root, '', projectId)
  for (const item of summary.items.filter((f) => /\.(csv|tsv|jsonl?)$/i.test(f.name))) {
    try {
      files.push({ path: item.path, name: item.name, ...(await hashFile(item.path)) })
    } catch {}
  }
  return files
}

function staleImports(task, runs, files) {
  const imported = (runs || []).filter((r) => r.taskId === task.id && r.sourceHash)
  if (!imported.length || !files.length) return []
  const latest = new Map()
  for (const run of imported) {
    const prev = latest.get(run.sourcePath || run.source)
    if (!prev || prev.at < run.at) latest.set(run.sourcePath || run.source, run)
  }
  const stale = []
  for (const file of files) {
    const run = [...latest.values()].find(
      (r) => r.sourcePath === file.path || String(r.source || '').endsWith(file.name),
    )
    if (run && file.hash && run.sourceHash && run.sourceHash !== file.hash) stale.push(file)
  }
  return stale
}

async function downloadFile(task, projectId, remoteFile, dest) {
  const { call } = access(task.remote, projectId)
  const buf = await call('readFile', remoteFile)
  return writeFresh(dest, buf)
}

async function syncTask(store, projectId, task, win) {
  if (!task.remote) throw Error('该任务未绑定远程目录')
  const mirror =
    task.mirror ||
    path.join(store.pref('mirrorRoot') || path.join(require('electron').app.getPath('userData'), 'mirrors'), projectId, task.id)
  await ensureDir(mirror)
  for (const part of ['results', 'analysis', 'figures', 'logs']) await ensureDir(path.join(mirror, part))
  const summary = await inspect(task.path, task.remote, projectId)
  const copied = []
  for (const item of summary.items) {
    const rel = item.path.slice(task.path.length).replace(/^[/\\]/, '')
    const dest = path.join(mirror, rel.replaceAll('/', path.sep))
    if (fs.existsSync(dest)) {
      const local = await hashFile(dest)
      const remoteBuf = await access(task.remote, projectId).call('readFile', item.path)
      if (sha(remoteBuf) === local.hash) continue
    }
    copied.push(await downloadFile(task, projectId, item.path, dest))
  }
  const project = store.get(projectId)
  const tasks = (project.tasks || []).map((t) =>
    t.id === task.id
      ? {
          ...t,
          mirror,
          lastSync: new Date().toISOString(),
          lastSyncFiles: copied.length,
        }
      : t,
  )
  store.change(projectId, { field: 'tasks', value: tasks })
  notify(win, projectId)
  return { mirror, copied, summary }
}

async function checkRemote(task, projectId) {
  const summary = await inspect(task.path, task.remote, projectId)
  return {
    results: summary.results,
    logs: summary.logs,
    figures: summary.figures,
    reports: summary.reports,
    scripts: summary.scripts,
    status: summary.status,
    finished: summary.finished,
    items: summary.items.map((x) => ({ name: x.name, path: x.path, size: x.size })),
  }
}

function scheduleSync(store, projectId, win) {
  const key = projectId
  if (timers.has(key)) clearInterval(timers.get(key))
  const tick = async () => {
    const project = store.get(projectId)
    for (const task of project.tasks || []) {
      if (task.remote && Number(task.syncMinutes) > 0) {
        try {
          await syncTask(store, projectId, task, win)
        } catch {}
      }
    }
  }
  const minutes = Math.min(
    ...((store.get(projectId).tasks || [])
      .filter((t) => t.remote && Number(t.syncMinutes) > 0)
      .map((t) => Number(t.syncMinutes)) || [0]),
  )
  if (minutes > 0) timers.set(key, setInterval(tick, Math.max(1, minutes) * 60 * 1000))
}

async function archivePlot({ task, config, rows, png, pdf, script, name }) {
  const root = localRoot(task)
  if (!root) throw Error('请先为任务准备本地目录或同步远程结果')
  const figures = path.join(root, 'figures')
  await ensureDir(figures)
  const base = (name || 'figure').replace(/[<>:"|?*]/g, '_')
  const saved = {}
  if (png) saved.png = await writeFresh(path.join(figures, base + '.png'), Buffer.from(png.split(',').pop(), 'base64'))
  if (pdf)
    saved.pdf = await writeFresh(
      path.join(figures, base + '.pdf'),
      Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf, 'base64'),
    )
  saved.config = await writeFresh(
    path.join(figures, base + '.plot.json'),
    Buffer.from(JSON.stringify({ config, rowsName: name, savedAt: new Date().toISOString() }, null, 2)),
  )
  saved.script = await writeFresh(
    path.join(figures, base + '.plot.py'),
    Buffer.from(
      script ||
        '# Evident plot snapshot\nCONFIG = ' + JSON.stringify(config, null, 2) + '\n# Re-open this figure from the experiment task.\n',
    ),
  )
  return saved
}

async function saveReport(task, text, name) {
  const root = localRoot(task)
  if (!root) throw Error('请先为任务准备本地目录或同步远程结果')
  const analysis = path.join(root, 'analysis')
  await ensureDir(analysis)
  const file = await writeFresh(path.join(analysis, name || 'report-' + stamp() + '.md'), Buffer.from(text, 'utf8'))
  return file
}

async function importTaskCsv(task, projectId, file) {
  const remote = task.remote && !task.mirror ? task.remote : ''
  const target = remote ? file : file
  const { read, paths } = access(remote, projectId)
  const text = await read(target)
  const hash = sha(Buffer.from(text))
  return parseRuns(text, paths.basename(target)).map((r) => ({
    ...r,
    source: (remote || '') + target,
    sourcePath: target,
    sourceHash: hash,
    importedAt: new Date().toISOString(),
    taskId: task.id,
  }))
}

async function autoDiscover(store, projectId, root) {
  const { found } = await scanRoot(root, { depth: 2 })
  const project = store.get(projectId)
  const existing = new Set((project.tasks || []).map((t) => t.path + '|' + (t.remote || '')))
  const added = []
  for (const item of found) {
    const key = item.path + '|'
    if (existing.has(key)) continue
    added.push({
      id: require('node:crypto').randomUUID(),
      at: new Date().toISOString(),
      title: item.name,
      path: item.path,
      remote: '',
      auto: true,
    })
  }
  if (added.length) store.change(projectId, { field: 'tasks', value: [...added, ...(project.tasks || [])] })
  const roots = [...new Set([...(project.watchRoots || []), root])]
  store.change(projectId, { field: 'watchRoots', value: roots })
  return { found, added }
}

async function flow(data, { store, win }) {
  const { id, op } = data
  const project = store.get(id)
  const task = (project.tasks || []).find((t) => t.id === data.taskId)
  switch (op) {
    case 'watch':
      watchProject(store, id, win)
      scheduleSync(store, id, win)
      return { watching: true }
    case 'discoverRoot': {
      const result = await autoDiscover(store, id, data.root)
      watchProject(store, id, win)
      notify(win, id)
      return result
    }
    case 'scanRoot':
      return scanRoot(data.root, { depth: data.depth || 2, limit: data.limit })
    case 'fingerprint':
      return fingerprintResults(task, id)
    case 'stale': {
      const files = await fingerprintResults(task, id)
      return { files, stale: staleImports(task, project.runs, files) }
    }
    case 'checkRemote':
      return checkRemote(task, id)
    case 'sync':
      return syncTask(store, id, task, win)
    case 'archivePlot':
      return archivePlot({ ...data, task })
    case 'saveReport':
      return saveReport(task, data.text, data.name)
    case 'importCsv':
      return importTaskCsv(task, id, data.file)
    case 'writeLocal':
      return writeFresh(data.file, Buffer.from(data.bytes || data.text || '', data.bytes ? 'base64' : 'utf8'))
    default:
      throw Error('无效流程操作')
  }
}

function disposeFlow() {
  for (const id of [...watchers.keys()]) stopWatch(id)
  for (const timer of timers.values()) clearInterval(timer)
  timers.clear()
}

module.exports = {
  flow,
  watchProject,
  disposeFlow,
  scanRoot,
  writeFresh,
  staleImports,
  fingerprintResults,
}

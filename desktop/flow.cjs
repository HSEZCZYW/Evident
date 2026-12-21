const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { inspect, access } = require('./workspace.cjs')
const scheduler = require('./scheduler.cjs')
const {
  validateWindowsName,
  validateRel,
  localChild,
  inspectLocalTarget,
  ensureLocalDir,
} = require('./sync.cjs')

const watchers = new Map()
const IMPORT_LIMIT = 12 * 1024 * 1024
const MAX_REMOTE_HASH = 64 * 1024 * 1024
const MAX_PLOT_BYTES = 64 * 1024 * 1024
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const stamp = () => new Date().toISOString().replace(/[.:]/g, '-')
const isPlotConfig = (name) => /\.plot\.json$/i.test(String(name || ''))
const isResultName = (name) =>
  /\.(csv|tsv|jsonl?|xlsx)$/i.test(String(name || '')) && !isPlotConfig(name)

function notify(win, id) {
  if (win && !win.isDestroyed()) win.webContents.send('update', id)
}

function localRoot(task) {
  if (!task) return ''
  if (task.remote) return task.mirror || ''
  return task.path || ''
}

function insideDir(root, file) {
  if (typeof root !== 'string' || !root || typeof file !== 'string' || !file) return false
  const norm = (value) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const back = path.relative(norm(root), norm(file))
  return Boolean(back) && !back.startsWith('..') && !path.isAbsolute(back)
}

function mirrorStored(task, relative) {
  if (!task || !task.mirror || !relative) return ''
  if (Array.isArray(task.mirrorFiles)) {
    const entry = task.mirrorFiles.find((item) => item && item.relative === relative)
    if (entry) {
      if (typeof entry.stored !== 'string' || !entry.stored || entry.stored.includes('\0')) return ''
      const parts = entry.stored.split('/')
      if (!parts.every((part) => part && part !== '.' && part !== '..')) return ''
      return path.join(task.mirror, ...parts)
    }
  }
  const parts = relative.split('/')
  if (!parts.every((part) => part && part !== '.' && part !== '..')) return ''
  return path.join(task.mirror, ...parts)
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
    for (let i = 0; i < 100; i++) {
      const suffix = i ? stamp() + '-' + i : stamp()
      const next = path.join(parsed.dir, parsed.name + '-' + suffix + parsed.ext)
      try {
        await fsp.writeFile(next, data, { flag: 'wx' })
        return next
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
    }
    throw Error('无法创建唯一文件')
  }
}

async function hashFile(file) {
  const stat = await fsp.stat(file)
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return { hash: hash.digest('hex'), size: stat.size, mtime: stat.mtime.toISOString() }
}

async function hashRemote(acc, file) {
  const stat = await acc.call('stat', file)
  if (!stat || !stat.isFile()) return null
  const size = Number(stat.size) || 0
  if (size > MAX_REMOTE_HASH) return { size }
  const raw = await acc.call('readFile', file)
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  return { hash: sha(bytes), size: bytes.length }
}

function looksLikeExperiment(entries) {
  const files = entries.filter((e) => !e.dir && !isPlotConfig(e.name))
  return (
    files.some((e) => /^(task|任务|任务说明|plan)\.md$/i.test(e.name)) ||
    files.some((e) => /\.py$/i.test(e.name)) ||
    files.some((e) => /\.(csv|tsv|jsonl?)$/i.test(e.name)) ||
    entries.some((e) => e.dir && /^(results?|analysis|figures?|logs?)$/i.test(e.name))
  )
}

async function scanRoot(root, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 400
  const depth = Number.isFinite(options.depth) && options.depth > 0 ? Math.floor(options.depth) : 1
  const found = []
  const seen = new Set()
  let skipped = 0
  let budget = limit
  const skipPattern = /^(node_modules|__pycache__|\.|venv)/
  const internalPattern = /^(results?|analysis|figures?|logs?|outputs?|实验结果)$/i
  const push = (item) => {
    if (found.length >= limit) return
    if (seen.has(item.path)) return
    seen.add(item.path)
    found.push(item)
  }
  const reasonOf = (entries) =>
    entries.find((e) => !e.dir && /^(task|任务|任务说明|plan)\.md$/i.test(e.name))?.name ||
    entries.find((e) => !e.dir && /\.py$/i.test(e.name))?.name ||
    entries.find((e) => !e.dir && !isPlotConfig(e.name) && /\.(csv|tsv|jsonl?)$/i.test(e.name))
      ?.name ||
    entries.find((e) => e.dir && /^(results?|analysis|figures?|logs?)$/i.test(e.name))?.name

  const dirents = await fsp.readdir(root, { withFileTypes: true })
  const self = dirents
    .filter((d) => d.isFile() || d.isDirectory())
    .map((d) => ({ name: d.name, dir: d.isDirectory() }))
  if (looksLikeExperiment(self)) {
    push({ name: path.basename(root), path: root, reason: '项目根目录符合实验约定' })
  }

  const readEntries = async (full) => {
    if (budget <= 0 || found.length >= limit) {
      skipped++
      return null
    }
    budget--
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
      .filter((e) => e.dir && !skipPattern.test(e.name) && !internalPattern.test(e.name))
      .slice(0, limit)
      .map((e) => e.name)

  for (const name of subdirs(self)) {
    if (found.length >= limit || budget <= 0) break
    const full = path.join(root, name)
    const entries = await readEntries(full)
    if (!entries) continue
    if (looksLikeExperiment(entries)) {
      push({ name, path: full, reason: reasonOf(entries) })
      continue
    }
    if (depth < 2) continue
    for (const childName of subdirs(entries)) {
      if (found.length >= limit || budget <= 0) break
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
  for (const timer of current.timers) clearTimeout(timer)
  watchers.delete(id)
}

function watchProject(store, id, win) {
  stopWatch(id)
  const project = store.get(id)
  const roots = new Map()
  const autoRoots = Array.isArray(project.autoRoots) ? project.autoRoots : []
  for (const root of autoRoots) if (root) roots.set(root, 'auto')
  for (const root of project.watchRoots || []) if (root && !roots.has(root)) roots.set(root, 'refresh')
  for (const task of project.tasks || []) {
    if (!task) continue
    if (!task.remote && task.path && !roots.has(task.path)) roots.set(task.path, 'refresh')
    if (task.mirror && !roots.has(task.mirror)) roots.set(task.mirror, 'refresh')
  }
  const handles = []
  const timers = new Set()
  for (const [root, kind] of roots) {
    if (!root || !fs.existsSync(root)) continue
    let timer
    const ping = () => {
      clearTimeout(timer)
      timer = setTimeout(async () => {
        timers.delete(timer)
        if (kind === 'auto') {
          try {
            const { added } = await autoDiscover(store, id, root)
            if (added.length) watchProject(store, id, win)
          } catch {}
        }
        notify(win, id)
      }, 400)
      timers.add(timer)
    }
    try {
      handles.push(fs.watch(root, { recursive: true }, ping))
    } catch {
      try {
        handles.push(fs.watch(root, ping))
      } catch {}
    }
  }
  watchers.set(id, { handles, timers })
}

function safeResultSource(task, file) {
  if (!task || typeof file !== 'string') return file
  if (!task.mirror && !(Array.isArray(task.mirrorFiles) && task.mirrorFiles.length)) return file
  try {
    const mirror = require('./mirror.cjs')
    if (mirror && typeof mirror.resultSource === 'function') {
      const mapped = mirror.resultSource(task, file)
      return typeof mapped === 'string' ? mapped : file
    }
  } catch (e) {
    if (!e || e.code !== 'MODULE_NOT_FOUND') throw e
  }
  return file
}

async function fingerprintResults(task, projectId) {
  const files = []
  if (!task) return files
  const addLocal = async (physical, logical, name, sizeHint) => {
    try {
      const info = await hashFile(physical)
      files.push({ path: logical, name, size: info.size, hash: info.hash })
    } catch {
      if (Number.isFinite(sizeHint)) files.push({ path: logical, name, size: sizeHint })
    }
  }
  if (task.remote && task.mirror && fs.existsSync(task.mirror)) {
    const indexed = Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []
    if (indexed.length) {
      for (const raw of indexed) {
        if (!raw || typeof raw.relative !== 'string' || typeof raw.stored !== 'string') continue
        if (raw.stored.includes('\0') || raw.relative.includes('\0')) continue
        const name = path.posix.basename(raw.relative)
        if (!isResultName(name)) continue
        const parts = raw.stored.split('/')
        if (!parts.length || parts.some((part) => !part || part === '.' || part === '..')) continue
        const physical = path.join(task.mirror, ...parts)
        await addLocal(physical, safeResultSource(task, physical), name)
      }
      return files
    }
    const summary = await inspect(task.mirror, '', projectId)
    for (const item of summary.items.filter((f) => isResultName(f.name))) {
      await addLocal(item.path, safeResultSource(task, item.path), item.name, item.size)
    }
    return files
  }
  if (task.remote) {
    const summary = await inspect(task.path, task.remote, projectId)
    const acc = access(task.remote, projectId)
    for (const item of summary.items.filter((f) => isResultName(f.name))) {
      const entry = { path: safeResultSource(task, item.path), name: item.name, size: item.size }
      try {
        const info = await hashRemote(acc, item.path)
        if (info) Object.assign(entry, info)
      } catch {}
      files.push(entry)
    }
    return files
  }
  const root = task.path
  if (!root) return files
  const summary = await inspect(root, '', projectId)
  for (const item of summary.items.filter((f) => isResultName(f.name))) {
    await addLocal(item.path, safeResultSource(task, item.path), item.name, item.size)
  }
  return files
}

function staleImports(task, runs, files) {
  if (!task) return []
  const imported = (runs || []).filter((r) => r && r.taskId === task.id && r.sourceHash)
  if (!imported.length || !(files || []).length) return []
  const latest = new Map()
  for (const run of imported) {
    const keys = []
    if (typeof run.sourcePath === 'string' && run.sourcePath) keys.push(run.sourcePath)
    if (typeof run.source === 'string' && run.source) keys.push(run.source)
    for (const key of keys) {
      const prev = latest.get(key)
      if (!prev || String(prev.at || '') < String(run.at || '')) latest.set(key, run)
    }
  }
  const stale = []
  for (const file of files) {
    if (!file || isPlotConfig(file.name) || isPlotConfig(file.path)) continue
    const run = latest.get(file.path) || (file.sourcePath && latest.get(file.sourcePath))
    if (run && file.hash && run.sourceHash && run.sourceHash !== file.hash) stale.push(file)
  }
  return stale
}

async function inspectTask(task, projectId) {
  if (!task) throw Error('找不到任务')
  if (task.remote) {
    const mirror = require('./mirror.cjs')
    if (!mirror || typeof mirror.inspectTask !== 'function') throw Error('镜像巡检模块不可用')
    return mirror.inspectTask(task, projectId)
  }
  const root = task.path || ''
  if (!root) throw Error('任务目录无效')
  const summary = await inspect(root, '', projectId)
  const items = summary.items.map((item) => ({
    ...item,
    name: item.name,
    path: item.path,
    remote: '',
    relative: path.relative(root, item.path).split(path.sep).join('/'),
    sourcePath: item.path,
  }))
  return { ...summary, offline: false, items }
}

async function checkRemote(task, projectId) {
  if (!task) throw Error('找不到任务')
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
  scheduler.reconcileSchedules(store, projectId, win)
}

function syncTimerCount(projectId) {
  return scheduler.syncTimerCount(projectId)
}

function stopProject(id) {
  stopWatch(id)
  scheduler.clearProject(id)
}

function plotWorkerPath() {
  try {
    const electron = require('electron')
    if (electron && electron.app && electron.app.isPackaged && process.resourcesPath)
      return path.join(process.resourcesPath, 'plot.py')
  } catch {}
  return path.join(__dirname, 'plot.py')
}

async function ensureSafeDir(root, name) {
  if (typeof root !== 'string' || !root || !path.isAbsolute(root))
    throw Error('请先为任务准备本地目录或同步远程结果')
  validateRel(name)
  let rootStat
  try {
    rootStat = await fsp.lstat(root)
  } catch {
    throw Error('任务目录不存在')
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error('任务目录无效')
  const rootReal = await fsp.realpath(root)
  const target = localChild(root, name)
  await ensureLocalDir(root, name, new Set())
  const targetStat = await fsp.lstat(target)
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw Error('目标目录无效')
  const targetReal = await fsp.realpath(target)
  const back = path.relative(rootReal, targetReal)
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw Error('目标目录越界')
  return target
}

async function archivePlot(data, task) {
  if (!task) throw Error('找不到任务')
  const root = localRoot(task)
  const dir = await ensureSafeDir(root, 'figures')
  const archive = require('./plot-archive.cjs')
  if (!archive || typeof archive.archivePlot !== 'function') throw Error('绘图归档模块不可用')
  return archive.archivePlot({
    dir,
    name: data.name,
    rows: data.rows,
    config: data.config,
    source: data.source,
    png: data.png,
    pdf: data.pdf,
    workerPath: plotWorkerPath(),
  })
}

async function saveReport(task, text, name) {
  if (!task) throw Error('找不到任务')
  const root = localRoot(task)
  const analysis = await ensureSafeDir(root, 'analysis')
  let fileName
  if (name === undefined || name === null || name === '') {
    fileName = 'report-' + stamp() + '.md'
  } else {
    if (typeof name !== 'string') throw Error('文件名无效')
    validateWindowsName(name, '文件名')
    fileName = name
  }
  const file = localChild(analysis, fileName)
  try {
    const stat = await fsp.lstat(file)
    if (stat.isSymbolicLink()) throw Error('拒绝写入软链接')
    if (stat.isDirectory()) throw Error('目标位置是目录')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  return writeFresh(file, Buffer.from(text === undefined || text === null ? '' : String(text), 'utf8'))
}

async function importTaskCsv(task, projectId, file) {
  if (!task) throw Error('找不到任务')
  if (typeof file !== 'string' || !file.trim()) throw Error('文件路径无效')
  if (isPlotConfig(path.basename(file)) || isPlotConfig(path.posix.basename(file)))
    throw Error('绘图配置文件不是实验结果')
  const logical = safeResultSource(task, file)
  let localFile = ''
  if (task.mirror) {
    if (insideDir(task.mirror, file)) localFile = file
    else if (task.remote) {
      const rel = remoteRelative(task.path, file)
      if (rel) {
        const candidate = mirrorStored(task, rel)
        if (candidate && fs.existsSync(candidate)) localFile = candidate
      }
    }
  }
  const actual = localFile || file
  const useRemote = Boolean(task.remote && !localFile)
  const remote = useRemote ? task.remote : ''
  const { call, paths } = access(remote, projectId)
  const info = await call('stat', actual)
  if (!info || !info.isFile()) throw Error('请选择结果文件')
  if (Number(info.size) > IMPORT_LIMIT) throw Error('文件过大，请下载后打开')
  const raw = await call('readFile', actual)
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  const sourceHash = sha(bytes)
  const { parseRuns } = require('./domain.mjs')
  const importedAt = new Date().toISOString()
  return parseRuns(text, paths.basename(actual)).map((r) => ({
    ...r,
    source: (remote || '') + logical,
    sourcePath: logical,
    sourceHash,
    importedAt,
    taskId: r.taskId ?? task.id,
  }))
}

async function autoDiscover(store, projectId, root, options = {}) {
  if (typeof root !== 'string' || !root.trim()) throw Error('目录无效')
  const target = path.resolve(root)
  const rememberRoot = !options || options.rememberRoot !== false
  const { found } = await scanRoot(target, { depth: 2 })
  let added = []
  const apply = () => {
    const project = store.get(projectId)
    const existing = new Set((project.tasks || []).map((task) => task && task.path))
    const ignored = new Set(project.ignoredTaskPaths || [])
    added = []
    for (const item of found) {
      if (ignored.has(item.path) || existing.has(item.path)) continue
      existing.add(item.path)
      added.push({
        id: randomUUID(),
        at: new Date().toISOString(),
        title: item.name,
        path: item.path,
        remote: '',
        auto: true,
      })
    }
    const autoRoots = Array.isArray(project.autoRoots) ? project.autoRoots : []
    const needRoot = rememberRoot && !autoRoots.includes(target)
    if (!added.length && !needRoot) return
    const commit = () => {
      if (added.length) {
        const latest = store.get(projectId)
        store.change(projectId, { field: 'tasks', value: [...added, ...(latest.tasks || [])] })
      }
      if (needRoot) {
        const latest = store.get(projectId)
        const roots = Array.isArray(latest.autoRoots) ? latest.autoRoots : []
        if (!roots.includes(target)) store.change(projectId, { field: 'autoRoots', value: [...roots, target] })
      }
    }
    if (typeof store.transaction === 'function') store.transaction(commit)
    else commit()
  }
  apply()
  return { found, added }
}

async function readLocalPlot(root, file) {
  if (typeof root !== 'string' || !root || !path.isAbsolute(root)) throw Error('任务目录无效')
  if (typeof file !== 'string' || !file.trim()) throw Error('文件路径无效')
  const rel = path.relative(path.resolve(root), path.resolve(file))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('文件不在任务目录内')
  const relPosix = rel.split(path.sep).join('/')
  const info = await inspectLocalTarget(root, relPosix)
  if (!info.exists) throw Error('文件不存在')
  const stat = await fsp.stat(info.target)
  if (!stat.isFile()) throw Error('请选择绘图配置文件')
  if (stat.size > MAX_PLOT_BYTES) throw Error('绘图配置文件过大')
  const text = (await fsp.readFile(info.target, 'utf8')).replace(/^\uFEFF/, '')
  return JSON.parse(text)
}

function remoteRelative(root, file) {
  if (typeof root !== 'string' || !root.startsWith('/')) return ''
  if (typeof file !== 'string' || !file.startsWith('/')) return ''
  const rel = path.posix.relative(path.posix.normalize(root), path.posix.normalize(file))
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) return ''
  return rel
}

async function readPlot(store, projectId, task, file) {
  if (!task) throw Error('找不到任务')
  if (typeof file !== 'string' || !file.trim()) throw Error('文件路径无效')
  if (!isPlotConfig(path.basename(file)) && !isPlotConfig(path.posix.basename(file)))
    throw Error('仅支持读取 .plot.json 文件')
  if (!task.remote) return readLocalPlot(task.path, file)
  if (task.mirror && insideDir(task.mirror, file)) return readLocalPlot(task.mirror, file)
  const rel = remoteRelative(task.path, file)
  if (rel && task.mirror && Array.isArray(task.mirrorFiles)) {
    const entry = task.mirrorFiles.find((e) => e && typeof e.relative === 'string' && e.relative === rel)
    if (entry && typeof entry.stored === 'string' && entry.stored && !entry.stored.includes('\0')) {
      const parts = entry.stored.split('/')
      if (parts.every((part) => part && part !== '.' && part !== '..')) {
        const physical = path.join(task.mirror, ...parts)
        try {
          return await readLocalPlot(task.mirror, physical)
        } catch (e) {
          if (!(e && (e.code === 'ENOENT' || /不存在/.test(String(e.message || ''))))) throw e
        }
      }
    }
  }
  if (!rel) throw Error('文件不在任务目录内')
  const acc = access(task.remote, projectId)
  const target = path.posix.join(task.path, rel)
  const info = await acc.call('stat', target)
  if (!info || !info.isFile()) throw Error('请选择绘图配置文件')
  if (Number(info.size) > MAX_PLOT_BYTES) throw Error('绘图配置文件过大')
  const raw = await acc.call('readFile', target)
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)).replace(/^\uFEFF/, '')
  return JSON.parse(text)
}

async function flow(data, { store, win }) {
  const { id, op } = data
  const project = store.get(id)
  const task = (project.tasks || []).find((t) => t.id === data.taskId)
  switch (op) {
    case 'watch': {
      watchProject(store, id, win)
      scheduleSync(store, id, win)
      let changed = false
      const roots = Array.isArray(store.get(id).autoRoots) ? store.get(id).autoRoots : []
      for (const root of roots) {
        try {
          const result = await autoDiscover(store, id, root)
          if (result.added.length) changed = true
        } catch {}
      }
      if (changed) {
        watchProject(store, id, win)
        scheduleSync(store, id, win)
      }
      notify(win, id)
      return { watching: true }
    }
    case 'discoverRoot': {
      if (typeof data.root !== 'string' || !data.root.trim()) throw Error('目录无效')
      const result = await autoDiscover(store, id, data.root)
      watchProject(store, id, win)
      scheduleSync(store, id, win)
      notify(win, id)
      return result
    }
    case 'scanRoot': {
      if (typeof data.root !== 'string' || !data.root.trim()) throw Error('目录无效')
      return scanRoot(data.root, { depth: data.depth || 2, limit: data.limit })
    }
    case 'inspectTask': {
      const summary = await inspectTask(task, id)
      const files = await fingerprintResults(task, id)
      const stale = staleImports(task, project.runs, files)
      let history = {}
      try {
        const mirror = require('./mirror.cjs')
        if (mirror && typeof mirror.mirrorHistory === 'function') history = await mirror.mirrorHistory(task)
      } catch {}
      return { ...summary, stale, history }
    }
    case 'fingerprint':
      return fingerprintResults(task, id)
    case 'stale': {
      const files = await fingerprintResults(task, id)
      return { files, stale: staleImports(task, project.runs, files) }
    }
    case 'checkRemote':
      return checkRemote(task, id)
    case 'sync':
      return scheduler.runSync(store, id, data.taskId, win)
    case 'archivePlot':
      return archivePlot(data, task)
    case 'readPlot':
      return readPlot(store, id, task, data.file)
    case 'saveReport':
      return saveReport(task, data.text, data.name)
    case 'importCsv':
      return importTaskCsv(task, id, data.file)
    default:
      throw Error('无效流程操作')
  }
}

function disposeFlow() {
  for (const id of [...watchers.keys()]) stopWatch(id)
  scheduler.disposeSchedules()
}

module.exports = {
  flow,
  watchProject,
  scheduleSync,
  syncTimerCount,
  autoDiscover,
  stopProject,
  disposeFlow,
  scanRoot,
  writeFresh,
  staleImports,
  fingerprintResults,
  saveReport,
}

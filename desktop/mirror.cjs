'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const {
  validateWindowsName,
  validateRel,
  localChild,
} = require('./sync.cjs')

const HIDDEN = '.evident'
const VERSIONS = HIDDEN + '/versions'
const ITEM_RE = /\.(md|csv|tsv|jsonl?|txt|log|png|pdf|svg|xlsx|py)$/i
const RESULT_RE = /\.(csv|tsv|jsonl?|xlsx)$/i
const PLOT_JSON_RE = /\.plot\.json$/i
const TASK_SPEC_RE = /^(task|plan|任务|任务说明)\.md$/i
const README_SPEC_RE = /^readme\.md$/i
const REPORT_SPEC_RE = /^(task|plan|任务说明|readme)\.md$/i

function workspace() {
  return require('./workspace.cjs')
}

function lstatOrNull(file) {
  return fsp.lstat(file).catch((e) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
}

async function safeExistingDir(dir) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return false
  const abs = path.resolve(dir)
  try {
    if (await entryIsLink(path.dirname(abs), path.basename(abs))) return false
    const st = await lstatOrNull(abs)
    return Boolean(st && !st.isSymbolicLink() && st.isDirectory())
  } catch {
    return false
  }
}

async function entryIsLink(parent, name) {
  let entries
  try {
    entries = await fsp.readdir(parent, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  const wanted = process.platform === 'win32' ? String(name).toLowerCase() : String(name)
  const ent = entries.find((e) =>
    process.platform === 'win32' ? e.name.toLowerCase() === wanted : e.name === wanted,
  )
  return Boolean(ent && ent.isSymbolicLink())
}

async function ensureSafeDir(abs, label) {
  if (typeof abs !== 'string' || !abs || /[\0\r\n]/.test(abs))
    throw Error(label + '无效')
  if (!path.isAbsolute(abs)) throw Error(label + '必须是绝对路径')
  const resolved = path.resolve(abs)
  const parsed = path.parse(resolved)
  let cur = parsed.root
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    const next = path.join(cur, part)
    if (await entryIsLink(cur, part))
      throw Error(label + '包含软链接或联接：' + next)
    let st = await lstatOrNull(next)
    if (!st) {
      try {
        await fsp.mkdir(next)
      } catch (e) {
        if (e.code !== 'EEXIST') throw Error('无法创建' + label + '：' + next)
      }
      st = await lstatOrNull(next)
    }
    if (!st) throw Error(label + '无效：' + next)
    if (st.isSymbolicLink() || (await entryIsLink(cur, part)))
      throw Error(label + '包含软链接或联接：' + next)
    if (!st.isDirectory()) throw Error(label + '中的同名项不是目录：' + next)
    cur = next
  }
  return resolved
}

async function ensureSafeRelDir(root, relDir, cache) {
  if (!relDir) return
  validateRel(relDir)
  let cur = root
  for (const part of relDir.split('/')) {
    const next = path.join(cur, part)
    if (cache.has(next)) {
      cur = next
      continue
    }
    if (await entryIsLink(cur, part))
      throw Error('目标路径包含软链接或联接：' + relDir)
    let st = await lstatOrNull(next)
    if (st) {
      if (st.isSymbolicLink() || (await entryIsLink(cur, part)))
        throw Error('目标路径包含软链接或联接：' + relDir)
      if (!st.isDirectory()) throw Error('目标路径中的同名项不是目录：' + relDir)
    } else {
      try {
        await fsp.mkdir(next)
      } catch (e) {
        if (e.code !== 'EEXIST')
          throw Error('无法创建本地目录 ' + next + '：' + (e.message || e))
      }
      st = await lstatOrNull(next)
      if (!st || st.isSymbolicLink() || (await entryIsLink(cur, part)) || !st.isDirectory())
        throw Error('目标路径中的同名项不是目录：' + relDir)
    }
    cache.add(next)
    cur = next
  }
}

async function safeInspectTarget(root, rel) {
  validateRel(rel)
  const parts = rel.split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    const parent = cur
    cur = path.join(cur, parts[i])
    if (await entryIsLink(parent, parts[i]))
      throw Error('目标路径包含软链接或联接：' + rel)
    const st = await lstatOrNull(cur)
    if (!st) break
    if (st.isSymbolicLink()) throw Error('目标路径包含软链接：' + rel)
    if (!st.isDirectory()) throw Error('目标路径中的同名项不是目录：' + rel)
  }
  const target = localChild(root, rel)
  const base = parts[parts.length - 1]
  const parent = path.dirname(target)
  if (await entryIsLink(parent, base)) throw Error('拒绝写入软链接目标：' + rel)
  const st = await lstatOrNull(target)
  if (!st) return { target, exists: false }
  if (st.isSymbolicLink()) throw Error('拒绝写入软链接目标：' + rel)
  if (st.isDirectory()) throw Error('目标位置存在同名目录，无法写入文件：' + rel)
  if (!st.isFile()) throw Error('目标已存在且不是普通文件：' + rel)
  return { target, exists: true }
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const rs = fs.createReadStream(file)
    rs.on('error', reject)
    rs.on('data', (chunk) => hash.update(chunk))
    rs.on('end', () => resolve(hash.digest('hex')))
  })
}

function remoteRoot(value) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value))
    throw Error('远程任务目录无效')
  if (!path.posix.isAbsolute(value)) throw Error('远程任务目录必须是绝对路径')
  const norm = path.posix.normalize(value)
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

function posixInside(root, target) {
  const rel = path.posix.relative(root, target)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel))
    throw Error('远程路径越界：' + target)
  return rel
}

function remoteChild(root, rel) {
  const base = remoteRoot(root)
  validateRel(rel)
  const target = path.posix.join(base, ...rel.split('/'))
  const back = path.posix.relative(base, target)
  if (!back || back === '.' || back === '..' || back.startsWith('../') || path.posix.isAbsolute(back))
    throw Error('目标路径越界：' + rel)
  return target
}

function sourcePathFor(task, relative) {
  if (!task || !task.remote || typeof task.path !== 'string') return relative
  try {
    return remoteChild(task.path, relative)
  } catch {
    return relative
  }
}

function normalizeIndexEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const { relative, stored, hash } = entry
  if (typeof relative !== 'string' || typeof stored !== 'string' || typeof hash !== 'string')
    return null
  try {
    validateRel(relative)
    validateRel(stored)
  } catch {
    return null
  }
  return { relative, stored, hash }
}

async function resolveMirror(store, projectId, task, mirrorRoot) {
  if (task && task.mirror) {
    if (typeof task.mirror !== 'string' || /[\0\r\n]/.test(task.mirror))
      throw Error('镜像目录无效')
    if (!path.isAbsolute(task.mirror)) throw Error('镜像目录必须是绝对路径')
    return ensureSafeDir(task.mirror, '镜像目录')
  }
  const configured = (store && typeof store.pref === 'function' ? store.pref('mirrorRoot') : '') || mirrorRoot
  let base
  if (configured) {
    if (typeof configured !== 'string' || /[\0\r\n]/.test(configured))
      throw Error('镜像根目录无效')
    if (!path.isAbsolute(configured)) throw Error('镜像根目录必须是绝对路径')
    base = await ensureSafeDir(configured, '镜像根目录')
  } else {
    let app = null
    try {
      const electron = require('electron')
      app = electron && electron.app
    } catch {
      app = null
    }
    if (!app || typeof app.getPath !== 'function')
      throw Error('未配置镜像根目录，且无法获取应用数据目录')
    const userData = app.getPath('userData')
    if (typeof userData !== 'string' || !path.isAbsolute(userData))
      throw Error('应用数据目录无效')
    base = await ensureSafeDir(path.join(userData, 'mirrors'), '镜像根目录')
  }
  if (typeof projectId !== 'string' || !projectId) throw Error('缺少项目编号')
  validateWindowsName(projectId, '项目编号')
  validateWindowsName(task && task.id, '任务编号')
  const rel = projectId + '/' + (task && task.id)
  await ensureSafeRelDir(base, rel, new Set())
  return localChild(base, rel)
}

async function ensureMirrorDirs(mirror, cache) {
  for (const part of ['results', 'analysis', 'figures', 'logs'])
    await ensureSafeRelDir(mirror, part, cache)
}

function versionRel(relative, hash) {
  return VERSIONS + '/' + hash + '/' + relative
}

async function downloadToTemp(io, remotePath, mirror, expectedSize) {
  const tmp = path.join(mirror, '.evident-' + randomUUID() + '.partial')
  const hash = createHash('sha256')
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  try {
    const rs = io.createReadStream(remotePath, { flags: 'r' })
    const ws = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
    await pipeline(rs, meter, ws)
    const st = await fsp.lstat(tmp)
    if (!st.isFile()) throw Error('镜像临时文件无效：' + remotePath)
    const wants = expectedSize == null ? NaN : Number(expectedSize)
    if (Number.isFinite(wants) && wants >= 0 && st.size !== wants)
      throw Error('远程文件大小不一致：' + remotePath)
    const digest = hash.digest('hex')
    if ((await hashFile(tmp)) !== digest) throw Error('镜像下载校验失败：' + remotePath)
    return { tmp, hash: digest }
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {})
    throw e
  }
}

async function publishNoOverwrite(tmp, target) {
  try {
    await fsp.link(tmp, target)
    return true
  } catch (e) {
    if (e.code === 'EEXIST') return false
    if (!['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EINVAL', 'EACCES'].includes(e.code)) throw e
    try {
      await fsp.copyFile(tmp, target, fs.constants.COPYFILE_EXCL)
      return true
    } catch (err) {
      if (err.code === 'EEXIST') return false
      throw err
    }
  }
}

function fallbackSummarize(items, read) {
  return (async () => {
    const spec =
      items.find((f) => TASK_SPEC_RE.test(f.name)) || items.find((f) => README_SPEC_RE.test(f.name))
    const task = spec ? await read(spec.path, 1024 * 1024) : ''
    const status = task.match(/^(?:status|状态)\s*[:：]\s*(.+)$/im)?.[1]?.trim()
    const checks = [...task.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)]
    const done = checks.filter((x) => x[1] !== ' ').length
    const finished = status
      ? /^(done|completed|已完成|完成)$/i.test(status)
      : checks.length > 0 && done === checks.length
    return {
      items,
      task,
      status,
      finished,
      done,
      total: checks.length,
      results: items.filter((f) => RESULT_RE.test(f.name) && !PLOT_JSON_RE.test(f.name)).length,
      scripts: items.filter((f) => /\.py$/i.test(f.name)).map((f) => f.path),
      logs: items.filter((f) => /\.(log|txt|out|err)$/i.test(f.name)).length,
      figures: items.filter((f) => /\.(png|pdf|svg)$/i.test(f.name)).length,
      reports: items.filter((f) => /\.md$/i.test(f.name) && !REPORT_SPEC_RE.test(f.name)).length,
    }
  })()
}

async function summarize(items, read) {
  const ws = workspace()
  if (typeof ws.summarizeItems === 'function') {
    const value = await ws.summarizeItems(items, read)
    if (value && typeof value === 'object') return value
  }
  return fallbackSummarize(items, read)
}

function finishSummary(summary, offline) {
  const items = Array.isArray(summary.items) ? summary.items : []
  summary.items = items
  summary.results = items.filter((f) => RESULT_RE.test(f.name) && !PLOT_JSON_RE.test(f.name)).length
  if (typeof summary.task !== 'string') summary.task = ''
  if (!Array.isArray(summary.scripts))
    summary.scripts = items.filter((f) => /\.py$/i.test(f.name)).map((f) => f.path)
  if (!Number.isFinite(summary.logs))
    summary.logs = items.filter((f) => /\.(log|txt|out|err)$/i.test(f.name)).length
  if (!Number.isFinite(summary.figures))
    summary.figures = items.filter((f) => /\.(png|pdf|svg)$/i.test(f.name)).length
  if (!Number.isFinite(summary.reports))
    summary.reports = items.filter(
      (f) => /\.md$/i.test(f.name) && !REPORT_SPEC_RE.test(f.name),
    ).length
  if (!Number.isFinite(summary.done)) summary.done = 0
  if (!Number.isFinite(summary.total)) summary.total = 0
  if (typeof summary.finished !== 'boolean') summary.finished = false
  summary.offline = Boolean(offline)
  return summary
}

async function scanMirrorLegacy(mirror) {
  const out = []
  async function walk(absDir, relDir, depth) {
    if (depth > 40) return
    let entries
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
    for (const ent of entries) {
      const name = ent.name
      if (!name || name === '.' || name === '..' || ent.isSymbolicLink()) continue
      const abs = path.join(absDir, name)
      let st
      try {
        st = await fsp.lstat(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (name.startsWith('.') || /^(node_modules|__pycache__|venv)/.test(name)) continue
        const next = relDir ? relDir + '/' + name : name
        try {
          validateRel(next)
        } catch {
          continue
        }
        await walk(abs, next, depth + 1)
      } else if (st.isFile()) {
        const rel = relDir ? relDir + '/' + name : name
        if (!ITEM_RE.test(name)) continue
        try {
          validateRel(rel)
        } catch {
          continue
        }
        out.push({ rel, abs, size: st.size })
      }
    }
  }
  await walk(mirror, '', 0)
  return out
}

async function collectOfflineItems(task, mirror) {
  const map = new Map()
  const covered = new Set()
  for (const raw of Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []) {
    const entry = normalizeIndexEntry(raw)
    if (!entry) continue
    covered.add(entry.relative)
    let info
    try {
      info = await safeInspectTarget(mirror, entry.stored)
    } catch {
      continue
    }
    if (!info.exists) continue
    let size
    try {
      size = (await fsp.stat(info.target)).size
    } catch {}
    map.set(entry.relative, {
      name: path.posix.basename(entry.relative),
      path: info.target,
      remote: '',
      relative: entry.relative,
      sourcePath: sourcePathFor(task, entry.relative),
      dir: false,
      size,
    })
  }
  for (const f of await scanMirrorLegacy(mirror)) {
    if (covered.has(f.rel)) continue
    map.set(f.rel, {
      name: path.posix.basename(f.rel),
      path: f.abs,
      remote: '',
      relative: f.rel,
      sourcePath: sourcePathFor(task, f.rel),
      dir: false,
      size: f.size,
    })
  }
  return [...map.values()].sort((a, b) => a.relative.localeCompare(b.relative, 'zh', { numeric: true }))
}

async function collectLocalArtifacts(task, mirror) {
  const map = new Map()
  const covered = new Set()
  const inArtifacts = (rel) =>
    rel === 'figures' ||
    rel.startsWith('figures/') ||
    rel === 'analysis' ||
    rel.startsWith('analysis/')
  for (const raw of Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []) {
    const entry = normalizeIndexEntry(raw)
    if (!entry || !inArtifacts(entry.relative)) continue
    covered.add(entry.relative)
    let info
    try {
      info = await safeInspectTarget(mirror, entry.stored)
    } catch {
      continue
    }
    if (!info.exists) continue
    let size
    try {
      size = (await fsp.stat(info.target)).size
    } catch {}
    map.set(entry.relative, { relative: entry.relative, path: info.target, size })
  }
  async function walk(absDir, relDir, depth) {
    if (depth > 40) return
    let entries
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
    for (const ent of entries) {
      const name = ent.name
      if (!name || name === '.' || name === '..' || ent.isSymbolicLink()) continue
      const abs = path.join(absDir, name)
      let st
      try {
        st = await fsp.lstat(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (name.startsWith('.')) continue
        const next = relDir + '/' + name
        try {
          validateRel(next)
        } catch {
          continue
        }
        await walk(abs, next, depth + 1)
      } else if (st.isFile()) {
        const rel = relDir + '/' + name
        if (!ITEM_RE.test(name) || covered.has(rel)) continue
        try {
          validateRel(rel)
        } catch {
          continue
        }
        map.set(rel, { relative: rel, path: abs, size: st.size })
      }
    }
  }
  for (const top of ['figures', 'analysis']) {
    const dir = path.join(mirror, top)
    if (await entryIsLink(mirror, top)) continue
    const st = await lstatOrNull(dir)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
    await walk(dir, top, 0)
  }
  return [...map.values()]
}

async function onlineSummary(task, projectId) {
  const root = remoteRoot(task.path)
  const ws = workspace()
  const access = ws.access(task.remote, projectId)
  if (!access.io) throw Error('请先连接 SSH')
  const listing = await access.list(root)
  const realRoot = path.posix.normalize(listing.path)
  if (!path.posix.isAbsolute(realRoot)) throw Error('远程任务目录无效')
  const base = await ws.inspect(root, task.remote, projectId)
  const readMap = new Map()
  const items = []
  const seen = new Set()
  for (const raw of base.items || []) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.path !== 'string') continue
    const itemPath = path.posix.normalize(raw.path)
    if (!path.posix.isAbsolute(itemPath)) throw Error('远程文件路径无效：' + raw.path)
    const rel = posixInside(realRoot, itemPath)
    validateRel(rel)
    if (seen.has(rel)) continue
    seen.add(rel)
    const sourcePath = remoteChild(root, rel)
    items.push({ ...raw, remote: task.remote, relative: rel, sourcePath })
    readMap.set(raw.path, (p, limit) => access.read(p, limit))
  }
  if (typeof task.mirror === 'string' && task.mirror && path.isAbsolute(task.mirror)) {
    const mirror = path.resolve(task.mirror)
    if (await safeExistingDir(mirror)) {
      const local = ws.access('', projectId)
      for (const f of await collectLocalArtifacts(task, mirror)) {
        if (seen.has(f.relative)) continue
        seen.add(f.relative)
        items.push({
          name: path.posix.basename(f.relative),
          path: f.path,
          remote: '',
          relative: f.relative,
          sourcePath: sourcePathFor(task, f.relative),
          dir: false,
          size: f.size,
        })
        readMap.set(f.path, (p, limit) => local.read(p, limit))
      }
    }
  }
  const summary = await summarize(items, async (p, limit) => {
    const reader = readMap.get(p)
    if (!reader) throw Error('无法读取任务说明：' + p)
    return reader(p, limit)
  })
  return finishSummary(summary, false)
}

async function localSummary(task, projectId) {
  if (typeof task.path !== 'string' || !task.path || /[\0\r\n]/.test(task.path))
    throw Error('本地任务目录无效')
  if (!path.isAbsolute(task.path)) throw Error('本地任务目录必须是绝对路径')
  const ws = workspace()
  const access = ws.access('', projectId)
  const base = await ws.inspect(task.path, '', projectId)
  const realRoot = await fsp.realpath(task.path)
  const items = []
  const seen = new Set()
  for (const raw of base.items || []) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.path !== 'string') continue
    let back
    try {
      back = path.relative(realRoot, path.resolve(raw.path))
    } catch {
      continue
    }
    if (!back || back === '.' || back === '..' || back.startsWith('..' + path.sep) || path.isAbsolute(back))
      continue
    const rel = back.split(path.sep).join('/')
    try {
      validateRel(rel)
    } catch {
      continue
    }
    if (seen.has(rel)) continue
    seen.add(rel)
    // list() expands the root (including Windows 8.3 names). Compute containment
    // against its real path, then keep the caller's spelling for source identity.
    const sourcePath = path.join(task.path, back)
    items.push({ ...raw, path: sourcePath, remote: '', relative: rel, sourcePath })
  }
  const summary = await summarize(items, (p, limit) => access.read(p, limit))
  return finishSummary(summary, false)
}

async function offlineSummary(task, projectId) {
  const items = []
  if (typeof task.mirror === 'string' && task.mirror && path.isAbsolute(task.mirror)) {
    const mirror = path.resolve(task.mirror)
    if (await safeExistingDir(mirror))
      items.push(...(await collectOfflineItems(task, mirror)))
  }
  const ws = workspace()
  const local = ws.access('', projectId)
  const summary = await summarize(items, (p, limit) => local.read(p, limit))
  return finishSummary(summary, true)
}

async function syncMirror(store, projectId, task, { mirrorRoot } = {}) {
  if (!task || typeof task !== 'object') throw Error('任务无效')
  if (!task.remote) throw Error('该任务未绑定远程目录')
  const mirror = await resolveMirror(store, projectId, task, mirrorRoot)
  const dirCache = new Set()
  await ensureMirrorDirs(mirror, dirCache)
  const root = remoteRoot(task.path)
  const ws = workspace()
  const access = ws.access(task.remote, projectId)
  if (!access.io) throw Error('请先连接 SSH')
  const listing = await access.list(root)
  const realRoot = path.posix.normalize(listing.path)
  if (!path.posix.isAbsolute(realRoot)) throw Error('远程任务目录无效')
  const base = await ws.inspect(root, task.remote, projectId)
  const plans = []
  const seen = new Set()
  for (const raw of base.items || []) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.path !== 'string') continue
    const itemPath = path.posix.normalize(raw.path)
    if (!path.posix.isAbsolute(itemPath)) throw Error('远程文件路径无效：' + raw.path)
    const relative = posixInside(realRoot, itemPath)
    validateRel(relative)
    if (seen.has(relative)) throw Error('远程列表包含重复路径：' + relative)
    seen.add(relative)
    const realItem = await access.call('realpath', itemPath)
    if (typeof realItem !== 'string' || !path.posix.isAbsolute(realItem))
      throw Error('远程文件路径无效：' + relative)
    posixInside(realRoot, path.posix.normalize(realItem))
    plans.push({
      raw,
      relative,
      remotePath: itemPath,
      sourcePath: remoteChild(root, relative),
    })
  }
  const index = new Map()
  for (const raw of Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []) {
    const entry = normalizeIndexEntry(raw)
    if (!entry) continue
    try {
      const info = await safeInspectTarget(mirror, entry.stored)
      if (info.exists) index.set(entry.relative, entry)
    } catch {}
  }
  const copied = []
  for (const plan of plans) {
    const { raw, relative, remotePath } = plan
    let tmp = ''
    try {
      const download = await downloadToTemp(access.io, remotePath, mirror, raw.size)
      tmp = download.tmp
      const digest = download.hash
      let stored = ''
      const original = await safeInspectTarget(mirror, relative)
      if (!original.exists) {
        if (await publishNoOverwrite(tmp, original.target)) {
          stored = relative
          copied.push(original.target)
        }
      }
      if (!stored) {
        const current = await safeInspectTarget(mirror, relative)
        if (!current.exists) throw Error('镜像目标发布失败：' + relative)
        if ((await hashFile(current.target)) === digest) stored = relative
        else {
          const hiddenRel = versionRel(relative, digest)
          validateRel(hiddenRel)
          await ensureSafeRelDir(mirror, path.posix.dirname(hiddenRel), dirCache)
          const hidden = await safeInspectTarget(mirror, hiddenRel)
          if (hidden.exists) {
            if ((await hashFile(hidden.target)) !== digest)
              throw Error('镜像版本文件校验失败：' + hiddenRel)
            stored = hiddenRel
          } else if (await publishNoOverwrite(tmp, hidden.target)) {
            stored = hiddenRel
            copied.push(hidden.target)
          } else {
            if ((await hashFile(hidden.target)) !== digest)
              throw Error('镜像版本文件校验失败：' + hiddenRel)
            stored = hiddenRel
          }
        }
      }
      index.set(relative, { relative, stored, hash: digest })
    } finally {
      if (tmp) await fsp.unlink(tmp).catch(() => {})
    }
  }
  const mirrorFiles = [...index.values()].sort((a, b) => a.relative.localeCompare(b.relative))
  const items = plans.map((plan) => ({
    ...plan.raw,
    remote: task.remote,
    relative: plan.relative,
    sourcePath: plan.sourcePath,
  }))
  const summary = finishSummary({ ...base, items }, false)
  return { mirror, copied, summary, mirrorFiles }
}

async function inspectTask(task, projectId) {
  if (!task || typeof task !== 'object') throw Error('任务无效')
  if (!task.remote) return localSummary(task, projectId)
  try {
    return await onlineSummary(task, projectId)
  } catch {
    return offlineSummary(task, projectId)
  }
}

async function mirrorHistory(task) {
  const history = {}
  if (!task || typeof task !== 'object') return history
  if (typeof task.mirror !== 'string' || !task.mirror || !path.isAbsolute(task.mirror)) return history
  const mirror = path.resolve(task.mirror)
  if (!(await safeExistingDir(mirror))) return history
  const relatives = new Set()
  for (const raw of Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []) {
    const entry = normalizeIndexEntry(raw)
    if (entry) relatives.add(entry.relative)
  }
  const versionsRoot = path.join(mirror, '.evident', 'versions')
  let hashDirs = []
  try {
    if (!(await entryIsLink(mirror, '.evident'))) {
      const hidden = path.join(mirror, '.evident')
      if (!(await entryIsLink(hidden, 'versions'))) {
        hashDirs = await fsp.readdir(versionsRoot, { withFileTypes: true })
      }
    }
  } catch {}
  for (const relative of [...relatives].sort()) {
    const versions = []
    const seen = new Set()
    const add = async (stored) => {
      if (seen.has(stored)) return
      let info
      try {
        info = await safeInspectTarget(mirror, stored)
      } catch {
        return
      }
      if (!info.exists) return
      seen.add(stored)
      versions.push({
        relative,
        stored,
        hash: await hashFile(info.target),
        path: info.target,
      })
    }
    await add(relative)
    for (const ent of hashDirs) {
      if (!ent || !ent.isDirectory() || ent.isSymbolicLink()) continue
      const hash = ent.name
      if (!/^[0-9a-f]{64}$/i.test(hash)) continue
      await add(versionRel(relative, hash.toLowerCase()))
    }
    if (versions.length) history[relative] = versions
  }
  return history
}

function resultSource(task, file) {
  if (!task || typeof task !== 'object' || !task.remote || typeof file !== 'string') return file
  if (typeof task.mirror !== 'string' || !task.mirror || !path.isAbsolute(task.mirror)) return file
  const mirror = path.resolve(task.mirror)
  const abs = path.resolve(file)
  const back = path.relative(mirror, abs)
  if (!back || back === '.' || back === '..' || back.startsWith('..' + path.sep) || path.isAbsolute(back))
    return file
  const physical = back.split(path.sep).join('/')
  try {
    validateRel(physical)
  } catch {
    return file
  }
  let logical = ''
  for (const raw of Array.isArray(task.mirrorFiles) ? task.mirrorFiles : []) {
    const entry = normalizeIndexEntry(raw)
    if (entry && entry.stored === physical) {
      logical = entry.relative
      break
    }
  }
  if (!logical) {
    if (physical === HIDDEN || physical.startsWith(HIDDEN + '/')) return file
    logical = physical
  }
  try {
    return remoteChild(task.path, logical)
  } catch {
    return file
  }
}

module.exports = { syncMirror, inspectTask, resultSource, mirrorHistory }

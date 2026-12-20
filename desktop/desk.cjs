'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')
const { promisify, TextDecoder } = require('node:util')

const MAX_TEXT = 6 * 1024 * 1024
const MAX_IMAGE = 20 * 1024 * 1024
const MAX_SEARCH_FILE = 2 * 1024 * 1024
const MAX_SEARCH_FILES = 2000
const MAX_MATCHES = 500
const MAX_FIND_FILES = 5000
const SEARCH_SKIP = /^(?:\.evident-trash|\.git|\.svn|\.hg|\.idea|\.vscode|node_modules|__pycache__|\.venv|venv|env|dist|build|coverage|data|datasets?|results?|outputs?|figures?|logs?)$/i
const HEAVY_SKIP = /^(?:\.evident-trash|\.git|\.svn|\.hg|\.idea|\.vscode|node_modules|__pycache__|\.venv|venv|env|dist|build|coverage|\.cache|\.pytest_cache|\.mypy_cache|target)$/i
const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
}

const sha = (buf) => createHash('sha256').update(buf).digest('base64url')
const isMissingError = (e) => e && (e.code === 2 || e.code === 'ENOENT' || e.code === 'ENOTDIR')
const listableName = (n) =>
  typeof n === 'string' &&
  n.length > 0 &&
  n !== '.' &&
  n !== '..' &&
  n !== '.evident-trash' &&
  !/[\\/\0\r\n]/.test(n)
const validName = (n) =>
  listableName(n) && n.length <= 255 && !/[<>:"|?*]/.test(n) && !/[. ]$/.test(n)

function target(ctx, remote, id) {
  if (!ctx || typeof ctx.access !== 'function') throw Error('文件后端不可用')
  const isRemote = !!remote
  const a = ctx.access(remote || '', id)
  if (!a) throw Error('无法访问文件系统')
  if (isRemote && !a.io) throw Error('请先连接 ' + remote)
  const P = isRemote ? path.posix : path
  const call = (method, ...args) => {
    if (isRemote) {
      if (typeof a.call === 'function') return a.call(method, ...args)
      if (typeof a.io?.[method] !== 'function') throw Error('远程文件操作不可用：' + method)
      return promisify(a.io[method]).call(a.io, ...args)
    }
    if (typeof fs[method] !== 'function') throw Error('文件操作不可用：' + method)
    return fs[method](...args)
  }
  return { isRemote, P, call, io: isRemote ? a.io : null, remote: remote || '', id }
}

function needAbs(t, value, label = '路径') {
  if (typeof value !== 'string' || !value.trim() || !t.P.isAbsolute(value))
    throw Error(label + '必须为绝对路径')
  return t.P.normalize(value)
}

function isWithin(t, root, file) {
  const rel = t.P.relative(root, file)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + t.P.sep) && !t.P.isAbsolute(rel))
}

function samePath(t, a, b) {
  if (!t.isRemote && process.platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

async function readdirEntries(t, dir) {
  if (t.isRemote) {
    const list = await t.call('readdir', dir)
    const out = []
    for (const raw of Array.isArray(list) ? list : []) {
      const name = raw.filename
      if (!listableName(name)) continue
      const attrs = raw.attrs || raw
      const isDir = typeof attrs.isDirectory === 'function' ? attrs.isDirectory() : false
      const isFile = typeof attrs.isFile === 'function' ? attrs.isFile() : false
      if (!isDir && !isFile) continue
      out.push({ name, path: t.P.join(dir, name), dir: isDir, size: Number(attrs.size) || 0 })
    }
    return out
  }
  const list = await fs.readdir(dir, { withFileTypes: true })
  const out = []
  for (const d of list) {
    if (!listableName(d.name)) continue
    if (!d.isDirectory() && !d.isFile()) continue
    out.push({ name: d.name, path: path.join(dir, d.name), dir: d.isDirectory(), size: 0 })
  }
  return out
}

async function statPath(t, file) {
  try {
    if (t.isRemote) {
      const s = await t.call('stat', file)
      return {
        exists: true,
        isDir: s.isDirectory(),
        isFile: s.isFile(),
        size: Number(s.size) || 0,
        mtimeMs: Number(s.mtime) * 1000 || 0,
      }
    }
    const s = await fs.stat(file)
    return {
      exists: true,
      isDir: s.isDirectory(),
      isFile: s.isFile(),
      size: s.size,
      mtimeMs: s.mtimeMs,
      mode: s.mode,
    }
  } catch (e) {
    if (isMissingError(e)) return { exists: false }
    throw e
  }
}

async function readRawLimited(t, file, limit) {
  const st = await statPath(t, file)
  if (!st.exists) throw Error('文件不存在')
  if (st.isDir) throw Error('这是目录，不能作为文件读取')
  if (st.size > limit) {
    const e = Error('文件过大')
    e.code = 'TOO_LARGE'
    e.size = st.size
    throw e
  }
  const raw = await t.call('readFile', file)
  return { buf: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), st }
}

function splitMeta(buf) {
  let bom = false
  let payload = buf
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    bom = true
    payload = buf.subarray(3)
  } else if (
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return { ok: false, reason: 'binary', message: 'UTF-16 等非 UTF-8 编码暂不支持编辑', hash: sha(buf) }
  }
  if (payload.subarray(0, 8192).includes(0))
    return { ok: false, reason: 'binary', message: '二进制文件无法在编辑器中打开', hash: sha(buf) }
  let raw
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(payload)
  } catch {
    return { ok: false, reason: 'binary', message: '二进制或非 UTF-8 文件无法在编辑器中打开', hash: sha(buf) }
  }
  const crlf = (raw.match(/\r\n/g) || []).length
  const withoutCrlf = raw.replace(/\r\n/g, '')
  const lf = (withoutCrlf.match(/\n/g) || []).length
  const cr = (withoutCrlf.match(/\r/g) || []).length
  const eol = crlf > lf ? '\r\n' : '\n'
  const mixedEol = (crlf > 0 && (lf > 0 || cr > 0)) || (cr > 0 && lf > 0)
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  return { ok: true, text, bom, eol, mixedEol, encoding: 'utf-8', binary: false, hash: sha(buf) }
}

function encodeDoc(text, bom, eol) {
  if (typeof text !== 'string') throw Error('文本内容无效')
  if (text.includes('\0')) throw Error('文本包含空字符，已拒绝保存')
  if (text.length > MAX_TEXT) throw Error('文件超过 6 MB 编辑上限')
  if (eol !== '\n' && eol !== '\r\n') throw Error('换行符格式无效')
  const norm = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const body = eol === '\r\n' ? norm.replace(/\n/g, '\r\n') : norm
  const b = Buffer.from(body, 'utf8')
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b]) : b
}

async function readCurrentDoc(t, file) {
  const st = await statPath(t, file)
  if (!st.exists) return { ok: false, reason: 'missing', message: '文件不存在', file }
  if (st.isDir)
    return { ok: false, reason: 'directory', message: '目标是目录', file, size: st.size, mtimeMs: st.mtimeMs }
  if (st.size > MAX_TEXT)
    return {
      ok: false,
      reason: 'too-large',
      message: '文件超过 6 MB，无法在编辑器中打开',
      file,
      size: st.size,
      mtimeMs: st.mtimeMs,
      hash: null,
    }
  let buf
  try {
    const r = await readRawLimited(t, file, MAX_TEXT)
    buf = r.buf
  } catch (e) {
    if (e.code === 'TOO_LARGE')
      return {
        ok: false,
        reason: 'too-large',
        message: '文件超过 6 MB，无法在编辑器中打开',
        file,
        size: st.size,
        mtimeMs: st.mtimeMs,
        hash: null,
      }
    throw e
  }
  return { ...splitMeta(buf), file, size: buf.length, mtimeMs: st.mtimeMs, mode: st.mode }
}

function tmpPathFor(t, file) {
  const dir = t.P.dirname(file)
  const base = t.P.basename(file).slice(0, 36).replace(/[^a-zA-Z0-9._-]/g, '_')
  return t.P.join(dir, '.' + base + '.' + randomBytes(6).toString('hex') + '.evident-tmp')
}

async function writeTemp(t, file, buf, mode) {
  const tmp = tmpPathFor(t, file)
  try {
    if (t.isRemote) await t.call('writeFile', tmp, buf)
    else {
      const opts = { flag: 'wx' }
      if (typeof mode === 'number') opts.mode = mode
      await fs.writeFile(tmp, buf, opts)
    }
  } catch (e) {
    await removeTemp(t, tmp)
    throw e
  }
  return tmp
}

async function removeTemp(t, tmp) {
  try {
    await t.call('unlink', tmp)
  } catch {
    /* 临时文件清理失败不覆盖原始错误 */
  }
}

async function commitTemp(t, tmp, file) {
  if (t.isRemote) {
    try {
      await t.call('rename', tmp, file)
    } catch (e) {
      let done = false
      if (typeof t.io?.ext_openssh_rename === 'function') {
        try {
          await promisify(t.io.ext_openssh_rename).call(t.io, tmp, file)
          done = true
        } catch {
          /* 服务器不支持 posix-rename 时回退 */
        }
      }
      if (!done) {
        await removeTemp(t, tmp)
        throw e
      }
    }
  } else {
    try {
      await fs.rename(tmp, file)
    } catch (e) {
      await removeTemp(t, tmp)
      throw e
    }
  }
}

function snapshotConflict(snap) {
  if (!snap) return { ok: false, conflict: true, current: { ok: false, reason: 'missing', message: '文件不存在' } }
  const current = { ...snap }
  delete current.mode
  return { ok: false, conflict: true, current }
}

async function conditionalSave(t, file, buf, mode, stillValid) {
  const tmp = await writeTemp(t, file, buf, mode)
  try {
    const conflict = await stillValid()
    if (conflict) {
      await removeTemp(t, tmp)
      return conflict
    }
    await commitTemp(t, tmp, file)
    const st = await statPath(t, file)
    return { ok: true, hash: sha(buf), size: buf.length, mtimeMs: st.exists ? st.mtimeMs : Date.now() }
  } catch (e) {
    await removeTemp(t, tmp)
    throw e
  }
}

async function ensureDir(t, dir) {
  try {
    await t.call('mkdir', dir)
  } catch (e) {
    const st = await statPath(t, dir)
    if (!st.exists || !st.isDir) throw e
  }
}

async function collectFiles(t, root, { skip, maxFiles, maxDepth }) {
  const files = []
  const queue = [{ dir: root, depth: 0 }]
  let skipped = 0
  let truncated = false
  let seenDirs = 0
  while (queue.length && !truncated) {
    const { dir, depth } = queue.shift()
    seenDirs++
    if (seenDirs > 4000) {
      truncated = true
      break
    }
    let entries
    try {
      entries = await readdirEntries(t, dir)
    } catch (e) {
      if (samePath(t, dir, root)) throw e
      skipped++
      continue
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh', { numeric: true }))
    for (const e of entries) {
      if (e.dir) {
        if (skip.test(e.name)) skipped++
        else if (depth < maxDepth) queue.push({ dir: e.path, depth: depth + 1 })
        else skipped++
      } else {
        if (files.length >= maxFiles) {
          truncated = true
          break
        }
        files.push(e)
      }
    }
  }
  return { files, skipped, truncated }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function makeRegex(query, flags, global) {
  let src = flags.regex ? query : escapeRe(query)
  if (flags.wholeWord) src = '\\b(?:' + src + ')\\b'
  return new RegExp(src, (global ? 'g' : '') + (flags.caseSensitive ? '' : 'i'))
}

function clip(line, max = 400) {
  return line.length > max ? line.slice(0, max) + '…' : line
}

function countMatches(line, factory) {
  const re = factory()
  let n = 0
  let m
  while ((m = re.exec(line)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++
      if (re.lastIndex > line.length) break
      continue
    }
    n++
    if (n > 100000) break
  }
  return n
}

function replaceLine(line, factory, replacement) {
  return line.replace(factory(), replacement)
}

async function copyRemoteNode(t, src, dst, budget) {
  const st = await statPath(t, src)
  if (!st.exists) throw Error('源文件不存在：' + src)
  if (st.isDir) {
    await t.call('mkdir', dst)
    const entries = await readdirEntries(t, src)
    for (const e of entries) await copyRemoteNode(t, e.path, t.P.join(dst, e.name), budget)
    return
  }
  budget.files++
  budget.bytes += st.size
  if (budget.files > 3000 || budget.bytes > 200 * 1024 * 1024) throw Error('复制规模过大，请分批操作')
  const raw = await t.call('readFile', src)
  await t.call('writeFile', dst, Buffer.isBuffer(raw) ? raw : Buffer.from(raw))
}

async function copyLocalNode(src, dst) {
  await fs.cp(src, dst, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
}

async function moveNode(t, src, dst) {
  if (t.isRemote) {
    await t.call('rename', src, dst)
    return
  }
  try {
    await fs.rename(src, dst)
  } catch (e) {
    if (e.code !== 'EXDEV') throw e
    await copyLocalNode(src, dst)
    await fs.rm(src, { recursive: true, force: true })
  }
}

const uiKey = (id, remote) => 'desk:ui:' + JSON.stringify([id, remote || ''])
const draftKey = (id, remote, file) => 'desk:draft:' + JSON.stringify([id, remote || '', file])

async function prefRead(store, key) {
  if (!store || typeof store.pref !== 'function') throw Error('偏好存储不可用')
  const raw = await store.pref(key)
  return typeof raw === 'string' && raw ? raw : ''
}
async function prefWrite(store, key, value) {
  if (!store || typeof store.pref !== 'function') throw Error('偏好存储不可用')
  await store.pref(key, value)
}
async function prefJson(store, key) {
  const raw = await prefRead(store, key)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function showDeleteConfirm(ctx, remote, paths) {
  const dialog = ctx.dialog
  if (!dialog || typeof dialog.showMessageBox !== 'function') throw Error('无法弹出删除确认对话框')
  const list = paths.length > 12 ? [...paths.slice(0, 12), `… 以及另外 ${paths.length - 12} 项`] : paths
  const remoteTrash = remote ? '远程隐藏回收站 .evident-trash' : '系统回收站'
  const { response } = await dialog.showMessageBox(ctx.win, {
    type: 'warning',
    title: '确认删除',
    message: paths.length > 1 ? `确定删除所选 ${paths.length} 项？` : '确定删除所选项目？',
    detail: `将移入${remoteTrash}，可在文件管理器中手动恢复。\n\n${list.join('\n')}`,
    buttons: ['取消', '移入回收站'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  if (response !== 1) throw Error('已取消删除')
}

async function desk(data, ctx) {
  if (!data || typeof data !== 'object') throw Error('请求参数无效')
  const { id, op } = data
  if (typeof id !== 'string' || !id) throw Error('缺少项目 ID')
  const remote = typeof data.remote === 'string' ? data.remote : ''
  const store = ctx?.store
  const win = ctx?.win
  const dialog = ctx?.dialog
  const shell = ctx?.shell
  const makeT = () => target(ctx, remote, id)

  switch (op) {
    case 'list': {
      const t = makeT()
      const folder = needAbs(t, data.path, '目录')
      let dir
      if (t.isRemote) dir = await t.call('realpath', folder)
      else {
        try {
          dir = await fs.realpath(folder)
        } catch (e) {
          throw Error('目录不存在或无法访问：' + folder)
        }
      }
      const entries = await readdirEntries(t, dir)
      entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh', { numeric: true }))
      return { path: dir, parent: t.P.dirname(dir), entries }
    }

    case 'stamps': {
      const t = makeT()
      const files = Array.isArray(data.files) ? data.files.filter((f) => typeof f === 'string').slice(0, 100) : []
      const out = []
      for (const f of files) {
        try {
          const st = await statPath(t, f)
          out.push({ file: f, exists: st.exists, size: st.exists ? st.size : 0, mtimeMs: st.exists ? st.mtimeMs : 0 })
        } catch (e) {
          out.push({ file: f, exists: false, error: e.message || String(e) })
        }
      }
      return out
    }

    case 'read': {
      const t = makeT()
      const file = needAbs(t, data.file, '文件路径')
      return readCurrentDoc(t, file)
    }

    case 'image': {
      const t = makeT()
      const file = needAbs(t, data.file, '文件路径')
      const ext = t.P.extname(file).slice(1).toLowerCase()
      const mime = IMAGE_MIME[ext]
      if (!mime) throw Error('不支持的图片格式')
      const { buf, st } = await readRawLimited(t, file, MAX_IMAGE)
      return {
        dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'),
        mime,
        size: buf.length,
        mtimeMs: st.mtimeMs,
      }
    }

    case 'save': {
      const t = makeT()
      const file = needAbs(t, data.file, '文件路径')
      if (typeof data.text !== 'string') throw Error('文本内容无效')
      const bom = !!data.bom
      const eol = data.eol === '\r\n' ? '\r\n' : '\n'
      const buf = encodeDoc(data.text, bom, eol)
      const force = !!data.force
      const orig = await readCurrentDoc(t, file)
      const origHash = typeof orig.hash === 'string' ? orig.hash : null
      let mode = typeof orig.mode === 'number' ? orig.mode : undefined
      let allowedCreate = false
      if (orig.ok === false && orig.reason === 'missing') {
        if (force && (data.expectedHash === null || data.expectedHash === undefined)) allowedCreate = true
        else return snapshotConflict(orig)
      } else {
        // 二进制、过大或目录不能被文本保存覆盖；即使 force 也只允许覆盖可读写的 UTF-8 文本
        if (orig.ok === false) return snapshotConflict(orig)
        if (force) {
          if (typeof data.expectedHash !== 'string' || !origHash || data.expectedHash !== origHash)
            return snapshotConflict(orig)
        } else if (typeof data.hash !== 'string' || !origHash || data.hash !== origHash) {
          return snapshotConflict(orig)
        }
      }
      return conditionalSave(t, file, buf, mode, async () => {
        const check = await readCurrentDoc(t, file)
        if (allowedCreate) {
          if (!(check.ok === false && check.reason === 'missing')) return snapshotConflict(check)
          return null
        }
        const nowHash = typeof check.hash === 'string' ? check.hash : null
        if (!nowHash || nowHash !== origHash) return snapshotConflict(check)
        return null
      })
    }

    case 'uiGet': {
      const value = await prefJson(store, uiKey(id, remote))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    }

    case 'uiSet': {
      const state = data.state
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw Error('界面状态无效')
      const text = JSON.stringify(state)
      if (text.length > 200000) throw Error('界面状态过大')
      await prefWrite(store, uiKey(id, remote), text)
      return true
    }

    case 'draftGet': {
      const file = typeof data.file === 'string' ? data.file : ''
      if (!file) throw Error('缺少文件路径')
      const draft = await prefJson(store, draftKey(id, remote, file))
      if (!draft || typeof draft !== 'object' || typeof draft.text !== 'string') return null
      return draft
    }

    case 'draftSet': {
      const file = typeof data.file === 'string' ? data.file : ''
      if (!file) throw Error('缺少文件路径')
      if (typeof data.text !== 'string' || data.text.length > MAX_TEXT) throw Error('草稿内容无效或过大')
      const draft = {
        text: data.text,
        hash: typeof data.hash === 'string' ? data.hash : null,
        bom: !!data.bom,
        eol: data.eol === '\r\n' ? '\r\n' : '\n',
        updatedAt: Number(data.updatedAt) || Date.now(),
      }
      await prefWrite(store, draftKey(id, remote, file), JSON.stringify(draft))
      return true
    }

    case 'draftDel': {
      const file = typeof data.file === 'string' ? data.file : ''
      if (!file) throw Error('缺少文件路径')
      await prefWrite(store, draftKey(id, remote, file), '')
      return true
    }

    case 'find': {
      const t = makeT()
      const root = needAbs(t, data.root, '项目根目录')
      const query = String(data.query || '').trim().toLowerCase()
      const { files, truncated, skipped } = await collectFiles(t, root, {
        skip: HEAVY_SKIP,
        maxFiles: MAX_FIND_FILES,
        maxDepth: 12,
      })
      const scored = []
      for (const f of files) {
        const rel = t.P.relative(root, f.path).replace(/\\/g, '/')
        const lowerRel = rel.toLowerCase()
        const base = f.name.toLowerCase()
        let score = 0
        if (query) {
          if (base === query) score = 1
          else if (base.startsWith(query)) score = 2 + (base.length - query.length) / 1000
          else if (base.includes(query)) score = 3 + base.indexOf(query) / 1000
          else if (lowerRel.includes(query)) score = 4 + lowerRel.indexOf(query) / 1000
          else {
            const parts = query.split(/[\\/]/).filter(Boolean)
            if (parts.length > 1 && parts.every((p) => lowerRel.includes(p))) score = 5
            else continue
          }
        }
        scored.push({ file: f.path, name: f.name, rel, score })
      }
      scored.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel, 'zh', { numeric: true }))
      return { files: scored.slice(0, 100), total: scored.length, scanned: files.length, truncated, skipped }
    }

    case 'search': {
      const t = makeT()
      const root = needAbs(t, data.root, '项目根目录')
      const query = String(data.query ?? '')
      if (!query) throw Error('请输入搜索内容')
      const flags = { regex: !!data.regex, caseSensitive: !!data.caseSensitive, wholeWord: !!data.wholeWord }
      try {
        makeRegex(query, flags, true)
      } catch (e) {
        throw Error('正则表达式无效：' + e.message)
      }
      const hasReplacement = data.replacement !== undefined && data.replacement !== null
      const replacement = hasReplacement ? String(data.replacement) : ''
      const { files, truncated: walkTruncated, skipped: skippedEntries } = await collectFiles(t, root, {
        skip: SEARCH_SKIP,
        maxFiles: MAX_SEARCH_FILES,
        maxDepth: 14,
      })
      const matches = []
      const changed = []
      let scanned = 0
      let skipped = 0
      let truncated = walkTruncated
      let total = 0
      for (const f of files) {
        let buf
        try {
          const st = await statPath(t, f.path)
          if (!st.exists || !st.isFile) {
            skipped++
            continue
          }
          if (st.size > MAX_SEARCH_FILE) {
            skipped++
            continue
          }
          const raw = await t.call('readFile', f.path)
          buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        } catch {
          skipped++
          continue
        }
        const meta = splitMeta(buf)
        if (!meta.ok) {
          skipped++
          continue
        }
        scanned++
        const lines = meta.text.split('\n')
        let count = 0
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          const re = makeRegex(query, flags, true)
          let m
          while ((m = re.exec(line)) !== null) {
            if (m[0].length === 0) {
              re.lastIndex++
              if (re.lastIndex > line.length) break
              continue
            }
            count++
            if (matches.length < MAX_MATCHES) {
              total++
              const item = {
                file: f.path,
                name: f.name,
                rel: t.P.relative(root, f.path).replace(/\\/g, '/'),
                line: i + 1,
                column: m.index + 1,
                match: clip(m[0], 200),
                before: clip(line),
              }
              if (hasReplacement) item.after = clip(replaceLine(line, () => makeRegex(query, flags, true), replacement))
              matches.push(item)
            } else {
              truncated = true
            }
          }
        }
        if (count > 0) {
          changed.push({
            file: f.path,
            name: f.name,
            rel: t.P.relative(root, f.path).replace(/\\/g, '/'),
            hash: meta.hash,
            count,
          })
        }
        if (matches.length >= MAX_MATCHES) {
          truncated = true
          break
        }
      }
      return {
        ok: true,
        matches,
        files: changed,
        scanned,
        skipped,
        skippedEntries,
        truncated,
        total,
        query,
        replacement: hasReplacement ? replacement : null,
      }
    }

    case 'replace': {
      const t = makeT()
      const root = needAbs(t, data.root, '项目根目录')
      const query = String(data.query ?? '')
      if (!query) throw Error('请输入搜索内容')
      const replacement = String(data.replacement ?? '')
      const flags = { regex: !!data.regex, caseSensitive: !!data.caseSensitive, wholeWord: !!data.wholeWord }
      try {
        makeRegex(query, flags, true)
      } catch (e) {
        throw Error('正则表达式无效：' + e.message)
      }
      const targets = Array.isArray(data.files) ? data.files : []
      if (!targets.length) throw Error('没有选择要替换的文件')
      const factory = () => makeRegex(query, flags, true)
      const plan = []
      for (const item of targets) {
        const file = needAbs(t, typeof item === 'string' ? item : item?.file, '文件路径')
        const expected = typeof item === 'string' ? null : item?.hash
        if (!isWithin(t, root, file) || samePath(t, root, file)) throw Error('目标文件不在项目根目录内')
        if (typeof expected !== 'string' || !expected) throw Error('替换预览缺少版本校验值，请重新搜索')
        const snap = await readCurrentDoc(t, file)
        if (!snap.ok) {
          if (snap.reason === 'binary') throw Error('文件不是 UTF-8 文本：' + t.P.basename(file))
          throw Error('文件无法读取：' + t.P.basename(file) + '（' + (snap.message || snap.reason) + '）')
        }
        if (snap.hash !== expected) throw Error('文件已被外部修改，请重新搜索替换预览：' + t.P.basename(file))
        const lines = snap.text.split('\n')
        let count = 0
        const out = lines.map((line) => {
          const n = countMatches(line, factory)
          if (!n) return line
          count += n
          return replaceLine(line, factory, replacement)
        })
        if (!count) {
          plan.push({ file, count: 0, hash: snap.hash })
          continue
        }
        const nextText = out.join('\n')
        const buf = encodeDoc(nextText, snap.bom, snap.eol)
        plan.push({ file, count, hash: snap.hash, buf })
      }
      const written = []
      let total = 0
      for (const p of plan) {
        if (!p.count) continue
        const result = await conditionalSave(t, p.file, p.buf, undefined, async () => {
          const now = await readCurrentDoc(t, p.file)
          if (!now.ok || now.hash !== p.hash)
            return { ok: false, conflict: true, error: '文件在替换过程中被修改：' + t.P.basename(p.file) }
          return null
        })
        if (!result.ok) throw Error('文件在替换过程中被修改：' + t.P.basename(p.file))
        written.push({ file: p.file, count: p.count })
        total += p.count
      }
      return { ok: true, files: written, total }
    }

    case 'mkdir': {
      const t = makeT()
      const parent = needAbs(t, data.parent, '父目录')
      const name = data.name
      if (!validName(name)) throw Error('目录名无效（不能包含 / \\ : * ? " < > | 或以点、空格结尾）')
      const st = await statPath(t, parent)
      if (!st.exists || !st.isDir) throw Error('父目录不存在')
      const dest = t.P.join(parent, name)
      if ((await statPath(t, dest)).exists) throw Error('同名文件或目录已存在')
      await t.call('mkdir', dest)
      return { path: dest }
    }

    case 'createFile': {
      const t = makeT()
      const parent = needAbs(t, data.parent, '父目录')
      const name = data.name
      if (!validName(name)) throw Error('文件名无效（不能包含 / \\ : * ? " < > | 或以点、空格结尾）')
      const st = await statPath(t, parent)
      if (!st.exists || !st.isDir) throw Error('父目录不存在')
      const dest = t.P.join(parent, name)
      if ((await statPath(t, dest)).exists) throw Error('同名文件或目录已存在')
      const content = typeof data.text === 'string' ? Buffer.from(data.text, 'utf8') : Buffer.alloc(0)
      try {
        await t.call('writeFile', dest, content, { flag: 'wx' })
      } catch (e) {
        if (isMissingError(e)) throw e
        if ((await statPath(t, dest)).exists) throw Error('同名文件或目录已存在')
        throw e
      }
      return { path: dest }
    }

    case 'rename': {
      const t = makeT()
      const from = needAbs(t, data.from, '原路径')
      const name = data.name
      if (!validName(name)) throw Error('名称无效（不能包含 / \\ : * ? " < > | 或以点、空格结尾）')
      const root = data.root ? needAbs(t, data.root, '项目根目录') : null
      if (root) {
        if (!isWithin(t, root, from)) throw Error('路径不在项目根目录内')
        if (samePath(t, root, from)) throw Error('不能重命名根目录')
      }
      const st = await statPath(t, from)
      if (!st.exists) throw Error('原文件或目录不存在')
      const to = t.P.join(t.P.dirname(from), name)
      if (samePath(t, to, from)) return { path: from }
      if ((await statPath(t, to)).exists) throw Error('同名文件或目录已存在')
      await t.call('rename', from, to)
      return { path: to }
    }

    case 'delete': {
      const t = makeT()
      const root = needAbs(t, data.root, '项目根目录')
      const rawPaths = Array.isArray(data.paths) ? data.paths : []
      if (!rawPaths.length) throw Error('没有选择要删除的项目')
      const paths = []
      for (const p of rawPaths) {
        const file = needAbs(t, p, '删除路径')
        if (!isWithin(t, root, file)) throw Error('删除路径不在项目根目录内')
        if (samePath(t, root, file)) throw Error('不能删除项目根目录')
        if (!paths.some((x) => samePath(t, x, file))) paths.push(file)
      }
      // 同时选中父目录和其子项时只移入父目录，避免重复删除导致中途失败
      const top = []
      for (const p of [...paths].sort((a, b) => a.length - b.length)) {
        if (top.some((parent) => !samePath(t, parent, p) && isWithin(t, parent, p))) continue
        top.push(p)
      }
      for (const p of top) {
        const st = await statPath(t, p)
        if (!st.exists) throw Error('文件或目录不存在：' + p)
      }
      await showDeleteConfirm(ctx, remote, top)
      if (!t.isRemote) {
        if (!shell || typeof shell.trashItem !== 'function') throw Error('系统回收站不可用')
        for (const p of top) await shell.trashItem(p)
        return { ok: true, deleted: top }
      }
      const trashRoot = t.P.join(root, '.evident-trash')
      await ensureDir(t, trashRoot)
      const batch = t.P.join(
        trashRoot,
        new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'),
      )
      await ensureDir(t, batch)
      for (const p of top) {
        const base = t.P.basename(p)
        let dest = t.P.join(batch, base)
        let n = 1
        while ((await statPath(t, dest)).exists) dest = t.P.join(batch, base + '.' + n++)
        await t.call('rename', p, dest)
      }
      return { ok: true, deleted: top, trashedTo: batch }
    }

    case 'copy':
    case 'move': {
      const t = makeT()
      const root = needAbs(t, data.root, '项目根目录')
      const sources = Array.isArray(data.sources) ? data.sources : []
      if (!sources.length) throw Error('没有选择文件或目录')
      const dest = needAbs(t, data.dest, '目标目录')
      if (!isWithin(t, root, dest)) throw Error('目标目录不在项目根目录内')
      const destStat = await statPath(t, dest)
      if (!destStat.exists || !destStat.isDir) throw Error('目标目录不存在')
      const jobs = []
      const seen = new Set()
      for (const raw of sources) {
        const src = needAbs(t, raw, '源路径')
        if (!isWithin(t, root, src)) throw Error('源路径不在项目根目录内')
        if (samePath(t, root, src)) throw Error('不能复制或移动项目根目录')
        const st = await statPath(t, src)
        if (!st.exists) throw Error('源文件或目录不存在：' + src)
        const to = t.P.join(dest, t.P.basename(src))
        if (samePath(t, src, to)) throw Error('源路径和目标路径相同')
        if (isWithin(t, src, to)) throw Error('不能将文件夹复制或移动到其自身子目录')
        const key = t.isRemote ? to : to.toLowerCase()
        if (seen.has(key)) throw Error('多个同名项目会写入同一目标，请分批操作')
        seen.add(key)
        if ((await statPath(t, to)).exists) throw Error('目标已存在：' + to)
        jobs.push({ src, to })
      }
      const done = []
      try {
        for (const job of jobs) {
          if (op === 'copy') {
            if (t.isRemote) await copyRemoteNode(t, job.src, job.to, { files: 0, bytes: 0 })
            else await copyLocalNode(job.src, job.to)
          } else {
            await moveNode(t, job.src, job.to)
          }
          done.push(job.to)
        }
      } catch (e) {
        e.message = (e.message || String(e)) + (done.length ? '（已完成 ' + done.length + ' 项）' : '')
        throw e
      }
      return { ok: true, paths: done }
    }

    case 'reveal': {
      const t = makeT()
      if (t.isRemote) throw Error('远程文件请在文件树中定位')
      const file = needAbs(t, data.file, '文件路径')
      if (!(await statPath(t, file)).exists) throw Error('文件不存在')
      if (!shell || typeof shell.showItemInFolder !== 'function') throw Error('无法打开系统文件管理器')
      shell.showItemInFolder(file)
      return true
    }

    case 'pickFolder': {
      if (remote) throw Error('远程根目录请在文件树中选择或输入路径')
      if (!dialog || typeof dialog.showOpenDialog !== 'function') throw Error('目录选择对话框不可用')
      const result = await dialog.showOpenDialog(win, {
        title: '选择本地根目录',
        properties: ['openDirectory'],
        defaultPath: typeof data.defaultPath === 'string' && data.defaultPath ? data.defaultPath : undefined,
      })
      if (!result || result.canceled) return ''
      return result.filePaths?.[0] || ''
    }

    default:
      throw Error('无效的文件操作：' + op)
  }
}

module.exports = { desk }

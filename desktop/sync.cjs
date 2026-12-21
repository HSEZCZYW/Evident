'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')

const KEY = {
  configs: 'sync:configs',
  vault: 'sync:vault',
  settings: 'sync:settings',
  project: (id) => 'sync:project:' + id,
}
const DEFAULT_SETTINGS = { hidden: true, large: true, keys: true, custom: '' }
const LARGE_DIRS = new Set(
  [
    'node_modules', '__pycache__', '.venv', 'venv', '.git', '.svn', '.hg', '.idea', '.vscode',
    '.cache', '.ipynb_checkpoints', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
    'site-packages', 'dist', 'build', 'target', 'coverage', 'data', 'dataset', 'datasets',
    'checkpoints', 'weights', 'wandb', 'mlruns', 'runs',
  ].map((x) => x.toLowerCase()),
)
const KEY_RE = /^(id_(rsa|dsa|ecdsa|ed25519).*|.*\.(pem|key|p12|pfx|ppk)|\.env(\..*)?)$/i
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_FILES = 20000
const MAX_DEPTH = 40
const jobs = new Map()

class CancelError extends Error {
  constructor() {
    super('传输已取消')
    this.code = 'ECANCELED'
  }
}

function loadJSON(store, key, fallback) {
  try {
    const raw = store.pref(key)
    if (!raw) return fallback
    const value = JSON.parse(raw)
    return value ?? fallback
  } catch {
    return fallback
  }
}
function saveJSON(store, key, value) {
  store.pref(key, JSON.stringify(value))
}
function loadConfigs(store) {
  const value = loadJSON(store, KEY.configs, [])
  return Array.isArray(value) ? value.filter((x) => x && typeof x === 'object' && x.id) : []
}
function loadVault(store) {
  const value = loadJSON(store, KEY.vault, {})
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}
function loadProject(store, id) {
  const value = loadJSON(store, KEY.project(id), {})
  return {
    configId: typeof value.configId === 'string' ? value.configId : '',
    local: typeof value.local === 'string' ? value.local : '',
    folder: typeof value.folder === 'string' ? value.folder : '',
    autoUpload: value.autoUpload === true,
  }
}
function normalizeSettings(input) {
  const s = input && typeof input === 'object' ? input : {}
  return {
    hidden: s.hidden !== false,
    large: s.large !== false,
    keys: s.keys !== false,
    custom: typeof s.custom === 'string' ? s.custom.slice(0, 4000) : '',
  }
}
function loadSettings(store) {
  return normalizeSettings(loadJSON(store, KEY.settings, DEFAULT_SETTINGS))
}

let safeChecked = false
let safeApi = null
function safeStorage() {
  if (!safeChecked) {
    safeChecked = true
    try {
      const electron = require('electron')
      if (
        electron &&
        electron.safeStorage &&
        typeof electron.safeStorage.isEncryptionAvailable === 'function' &&
        electron.safeStorage.isEncryptionAvailable()
      )
        safeApi = electron.safeStorage
    } catch {
      safeApi = null
    }
  }
  return safeApi
}
function bindingFor(cfg) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        String(cfg.host || '').trim().toLowerCase(),
        Number(cfg.port) || 22,
        String(cfg.username || '').trim(),
        String(cfg.identity || '').trim(),
      ]),
    )
    .digest('hex')
}
function readSecret(store, cfg) {
  const vault = loadVault(store)
  const binding = bindingFor(cfg)
  const entry = vault[binding]
  if (!entry || typeof entry.enc !== 'string') return null
  const api = safeStorage()
  if (!api) return null
  try {
    const parsed = JSON.parse(api.decryptString(Buffer.from(entry.enc, 'base64')))
    if (!parsed || parsed.binding !== binding) return null
    return {
      password: typeof parsed.password === 'string' ? parsed.password : '',
      passphrase: typeof parsed.passphrase === 'string' ? parsed.passphrase : '',
    }
  } catch {
    return null
  }
}
function writeSecret(store, cfg, payload) {
  const api = safeStorage()
  if (!api) return false
  const binding = bindingFor(cfg)
  const vault = loadVault(store)
  vault[binding] = {
    enc: api.encryptString(JSON.stringify({ binding, ...payload })).toString('base64'),
  }
  saveJSON(store, KEY.vault, vault)
  return true
}
function cleanupSecret(store, binding) {
  const configs = loadConfigs(store)
  if (configs.some((c) => c.remember === true && bindingFor(c) === binding)) return
  const vault = loadVault(store)
  if (vault[binding]) {
    delete vault[binding]
    saveJSON(store, KEY.vault, vault)
  }
}
function publicConfig(store, cfg) {
  const vault = loadVault(store)
  return {
    id: cfg.id,
    name: cfg.name || '',
    host: cfg.host || '',
    port: cfg.port || 22,
    username: cfg.username || '',
    identity: cfg.identity || '',
    local: cfg.local || '',
    folder: cfg.folder || '',
    remember: cfg.remember === true,
    autoReconnect: cfg.autoReconnect !== false,
    hasSaved: Boolean(vault[bindingFor(cfg)]),
  }
}
function listPublic(store) {
  return loadConfigs(store).map((c) => publicConfig(store, c))
}
function scrub(text, secrets) {
  let out = String(text || '操作失败')
  for (const value of secrets || []) {
    if (typeof value === 'string' && value.length >= 3) out = out.split(value).join('***')
  }
  return out
}
function errorMessage(e, secrets) {
  if (e && e.code === 'ECANCELED') return '传输已取消'
  return scrub(e && e.message ? e.message : e, secrets)
}
function textValue(value, label, max = 512) {
  if (typeof value !== 'string') throw Error(label + '无效')
  const v = value.trim()
  if (!v) throw Error('请填写' + label)
  if (v.length > max || /[\0\r\n]/.test(v)) throw Error(label + '包含无效字符')
  return v
}
function validateHost(host) {
  const v = textValue(host, '主机名或 IP')
  if (/\s/.test(v)) throw Error('主机名不能包含空白字符')
  return v
}
function validateUsername(username) {
  const v = textValue(username, '用户名')
  if (/\s/.test(v)) throw Error('用户名不能包含空白字符')
  return v
}
function validatePort(port) {
  const n = Number(port)
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error('端口必须是 1-65535 的整数')
  return n
}
function validateLocalDir(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw Error('本地目录无效')
  const v = value.trim()
  if (!v) return ''
  if (/[\0\r\n]/.test(v)) throw Error('本地目录包含无效字符')
  if (!path.isAbsolute(v)) throw Error('本地目录必须是绝对路径')
  return path.normalize(v)
}
function validateRemoteDir(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw Error('远程目录无效')
  const v = value.trim()
  if (!v) return ''
  if (/[\0\r\n]/.test(v)) throw Error('远程目录包含无效字符')
  if (!v.startsWith('/')) throw Error('远程目录必须是绝对路径（以 / 开头）')
  return path.posix.normalize(v)
}
function validateWindowsName(name, label = '文件名') {
  if (typeof name !== 'string' || !name) throw Error(label + '为空')
  if (name === '.' || name === '..') throw Error('非法路径片段：' + name)
  if (name.length > 255) throw Error(label + '过长：' + name.slice(0, 32) + '…')
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) throw Error('名称包含 Windows 非法字符：' + name)
  if (/[. ]$/.test(name)) throw Error('名称不能以点或空格结尾：' + name)
  if (RESERVED.test(name.split('.')[0])) throw Error('名称为 Windows 保留设备名：' + name)
  return name
}
function validateRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.includes('\\'))
    throw Error('非法相对路径：' + String(rel))
  const parts = rel.split('/')
  for (const part of parts) validateWindowsName(part)
  return rel
}
function remoteChild(root, rel) {
  validateRel(rel)
  let cur = root
  for (const part of rel.split('/')) cur = path.posix.join(cur, part)
  const prefix = root === '/' ? '/' : root.replace(/\/+$/, '') + '/'
  if (cur !== root && !cur.startsWith(prefix)) throw Error('目标路径越界：' + rel)
  return cur
}
function localChild(root, rel) {
  validateRel(rel)
  const cur = path.resolve(root, ...rel.split('/'))
  const back = path.relative(root, cur)
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw Error('目标路径越界：' + rel)
  return cur
}
function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  try {
    return new RegExp('^' + escaped + '$', 'i')
  } catch {
    return null
  }
}
function isExcluded(rel, isDir, settings) {
  const parts = rel.split('/')
  const base = parts[parts.length - 1]
  if (settings.hidden && parts.some((p) => p.startsWith('.'))) return true
  const dirs = isDir ? parts : parts.slice(0, -1)
  if (settings.large && dirs.some((p) => LARGE_DIRS.has(p.toLowerCase()))) return true
  if (settings.keys && parts.some((p) => p === '.ssh' || KEY_RE.test(p))) return true
  const custom = String(settings.custom || '')
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean)
  for (const pat of custom) {
    const re = globToRegExp(pat)
    if (!re) continue
    if (re.test(rel) || re.test(base) || parts.some((p) => re.test(p))) return true
    if (pat.includes('/') && rel.startsWith(pat.replace(/\/+$/, '') + '/')) return true
  }
  return false
}
function isMissing(e) {
  return Boolean(e) && (e.code === 2 || e.code === 'ENOENT' || /no such file/i.test(e.message || ''))
}
function attrsIsDir(attrs) {
  return typeof attrs?.isDirectory === 'function' ? attrs.isDirectory() : (attrs?.mode & 0o170000) === 0o040000
}
function attrsIsFile(attrs) {
  return typeof attrs?.isFile === 'function' ? attrs.isFile() : (attrs?.mode & 0o170000) === 0o100000
}
function attrsIsSymlink(attrs) {
  return typeof attrs?.isSymbolicLink === 'function'
    ? attrs.isSymbolicLink()
    : (attrs?.mode & 0o170000) === 0o120000
}
function checkCancel(job) {
  if (job.canceled) throw new CancelError()
}
function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    if (typeof sftp[method] !== 'function') {
      reject(Error('SSH 会话不支持操作：' + method))
      return
    }
    try {
      sftp[method](...args, (err, value) => (err ? reject(err) : resolve(value)))
    } catch (e) {
      reject(e)
    }
  })
}
async function lstatLocalOrNull(file) {
  try {
    return await fsp.lstat(file)
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
async function lstatRemoteOrNull(sftp, file) {
  try {
    return await sftpCall(sftp, 'lstat', file)
  } catch (e) {
    if (isMissing(e)) return null
    throw e
  }
}
function cleanError(e) {
  const msg = e && e.message ? e.message : String(e || '未知错误')
  return msg.split(/\r?\n/)[0].slice(0, 500)
}

function parseSshCommand(input) {
  if (typeof input !== 'string') throw Error('请粘贴 SSH 命令')
  const line = input.trim()
  if (!line || /[\r\n]/.test(line)) throw Error('请粘贴单行 SSH 命令')
  const tokens = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(line))) tokens.push(m[1] ?? m[2] ?? m[3])
  if (!tokens.length) throw Error('请粘贴 SSH 命令')
  if (/^ssh(\.exe)?$/i.test(tokens[0])) tokens.shift()
  else throw Error('仅支持解析 ssh 命令（例如 ssh -p 22 user@host）')
  const out = { host: '', port: 22, username: '', identity: '' }
  let explicitPort = false
  let explicitUser = false
  const positional = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '--') {
      positional.push(...tokens.slice(i + 1))
      break
    }
    if (t === '-p') {
      if (!tokens[i + 1]) throw Error('-p 后缺少端口')
      out.port = validatePort(tokens[++i])
      explicitPort = true
    } else if (/^-p=/.test(t)) {
      out.port = validatePort(t.slice(3))
      explicitPort = true
    } else if (/^-p\d+$/.test(t)) {
      out.port = validatePort(t.slice(2))
      explicitPort = true
    } else if (t === '-i') {
      if (!tokens[i + 1]) throw Error('-i 后缺少私钥路径')
      out.identity = tokens[++i]
    } else if (/^-i=/.test(t)) {
      out.identity = t.slice(3)
    } else if (t === '-l') {
      if (!tokens[i + 1]) throw Error('-l 后缺少用户名')
      out.username = validateUsername(tokens[++i])
      explicitUser = true
    } else if (/^-l=/.test(t)) {
      out.username = validateUsername(t.slice(3))
      explicitUser = true
    } else if (/^-[oJFLDcbDeEIJKklmOQRSWw]$/.test(t)) {
      i++
    } else if (t.startsWith('-')) {
      // 忽略其它 ssh 开关
    } else {
      positional.push(t)
    }
  }
  if (!positional.length) throw Error('SSH 命令中缺少 user@host')
  let target = positional[0]
  if (!target || /\s/.test(target)) throw Error('无法解析 SSH 目标')
  let hostPart = target
  if (target.startsWith('[')) {
    const close = target.indexOf(']')
    if (close < 0) throw Error('IPv6 地址格式无效')
    hostPart = target.slice(1, close)
    const rest = target.slice(close + 1)
    if (rest.startsWith(':')) {
      if (!explicitPort) {
        out.port = validatePort(rest.slice(1))
        explicitPort = true
      }
    } else if (rest) throw Error('无法解析 SSH 目标')
  } else {
    const at = target.lastIndexOf('@')
    if (at >= 0) {
      if (!out.username && !explicitUser) out.username = validateUsername(target.slice(0, at))
      hostPart = target.slice(at + 1)
    }
    const colon = hostPart.lastIndexOf(':')
    if (colon > 0 && hostPart.indexOf(':') === colon && !explicitPort) {
      const maybePort = hostPart.slice(colon + 1)
      if (/^\d+$/.test(maybePort)) {
        out.port = validatePort(maybePort)
        hostPart = hostPart.slice(0, colon)
      }
    }
  }
  if (!hostPart) throw Error('SSH 命令中缺少主机')
  out.host = validateHost(hostPart)
  if (!out.username) out.username = ''
  return out
}

async function scanLocal(sources, settings, job) {
  const items = []
  const warnings = []
  const seen = new Set()
  let skipped = 0
  async function push(abs, rel, st) {
    validateRel(rel)
    if (seen.has(rel)) throw Error('多个源映射到同一目标：' + rel)
    if (items.length >= MAX_FILES) throw Error('文件数量超过限制（' + MAX_FILES + '）')
    seen.add(rel)
    items.push({ rel, source: abs, size: Number(st.size) || 0 })
  }
  async function walk(absDir, relDir, depth) {
    checkCancel(job)
    if (depth > MAX_DEPTH) throw Error('目录层级过深：' + relDir)
    const entries = await fsp.readdir(absDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      checkCancel(job)
      const name = ent.name
      const rel = relDir + '/' + name
      const abs = path.join(absDir, name)
      let st
      try {
        st = await fsp.lstat(abs)
      } catch (e) {
        throw Error('无法读取 ' + rel + '：' + cleanError(e))
      }
      if (st.isSymbolicLink()) {
        warnings.push({ path: rel, reason: '跳过软链接' })
        skipped++
        continue
      }
      const isDir = st.isDirectory()
      if (isExcluded(rel, isDir, settings)) {
        skipped++
        continue
      }
      validateRel(rel)
      if (isDir) await walk(abs, rel, depth + 1)
      else if (st.isFile()) await push(abs, rel, st)
      else skipped++
    }
  }
  for (const raw of sources) {
    checkCancel(job)
    if (typeof raw !== 'string' || !raw.trim()) throw Error('源路径无效')
    if (!path.isAbsolute(raw)) throw Error('源路径必须是绝对路径：' + raw)
    const abs = path.resolve(raw)
    let st
    try {
      st = await fsp.lstat(abs)
    } catch (e) {
      throw Error('源文件不存在或无法读取：' + abs)
    }
    const base = path.basename(abs)
    if (!base) throw Error('源路径无效：' + abs)
    if (st.isSymbolicLink()) throw Error('不支持传输软链接：' + abs)
    const isDir = st.isDirectory()
    if (!isDir && !st.isFile()) throw Error('不支持的源类型：' + abs)
    if (isExcluded(base, isDir, settings)) {
      skipped++
      continue
    }
    validateRel(base)
    if (isDir) await walk(abs, base, 0)
    else await push(abs, base, st)
  }
  return { items, warnings, skipped }
}

async function scanRemote(sftp, sources, settings, job) {
  const items = []
  const warnings = []
  const seen = new Set()
  let skipped = 0
  async function push(source, rel, attrs) {
    validateRel(rel)
    if (seen.has(rel)) throw Error('多个源映射到同一目标：' + rel)
    if (items.length >= MAX_FILES) throw Error('文件数量超过限制（' + MAX_FILES + '）')
    seen.add(rel)
    items.push({ rel, source, size: Number(attrs.size) || 0 })
  }
  async function walk(absDir, relDir, depth) {
    checkCancel(job)
    if (depth > MAX_DEPTH) throw Error('目录层级过深：' + relDir)
    const list = await sftpCall(sftp, 'readdir', absDir)
    const entries = Array.isArray(list) ? [...list].sort((a, b) => String(a.filename).localeCompare(String(b.filename))) : []
    for (const ent of entries) {
      checkCancel(job)
      const name = ent.filename
      if (name === '.' || name === '..') continue
      const rel = relDir + '/' + name
      const attrs = ent.attrs || {}
      if (attrsIsSymlink(attrs)) {
        warnings.push({ path: rel, reason: '跳过软链接' })
        skipped++
        continue
      }
      const isDir = attrsIsDir(attrs)
      if (isExcluded(rel, isDir, settings)) {
        skipped++
        continue
      }
      validateRel(rel)
      const source = path.posix.join(absDir, name)
      if (isDir) await walk(source, rel, depth + 1)
      else if (attrsIsFile(attrs)) await push(source, rel, attrs)
      else skipped++
    }
  }
  for (const raw of sources) {
    checkCancel(job)
    if (typeof raw !== 'string' || !raw.trim()) throw Error('远程源路径无效')
    if (/[\0\r\n]/.test(raw) || !path.posix.isAbsolute(raw)) throw Error('远程源路径必须是绝对路径：' + raw)
    const abs = path.posix.normalize(raw)
    const base = path.posix.basename(abs)
    if (!base || base === '.' || base === '..') throw Error('远程源路径无效：' + raw)
    const st = await lstatRemoteOrNull(sftp, abs)
    if (!st) throw Error('远程源文件不存在：' + abs)
    if (attrsIsSymlink(st)) throw Error('不支持传输软链接：' + abs)
    const isDir = attrsIsDir(st)
    if (!isDir && !attrsIsFile(st)) throw Error('不支持的源类型：' + abs)
    if (isExcluded(base, isDir, settings)) {
      skipped++
      continue
    }
    validateRel(base)
    if (isDir) await walk(abs, base, 0)
    else await push(abs, base, st)
  }
  return { items, warnings, skipped }
}

function checkPlanPaths(items) {
  const files = new Set()
  const dirs = new Set()
  for (const item of items) {
    const parts = item.rel.split('/')
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      if (files.has(dir)) throw Error('传输路径冲突：' + dir + ' 既是文件又是目录')
      dirs.add(dir)
    }
    if (files.has(item.rel)) throw Error('多个文件映射到同一目标：' + item.rel)
    if (dirs.has(item.rel)) throw Error('传输路径冲突：' + item.rel + ' 既是目录又是文件')
    files.add(item.rel)
  }
}

async function resolveRemoteDest(sftp, dest) {
  if (typeof dest !== 'string' || !dest.trim() || /[\0\r\n]/.test(dest)) throw Error('远程目标目录无效')
  if (!dest.startsWith('/')) throw Error('远程目标目录必须是绝对路径')
  let real
  try {
    real = await sftpCall(sftp, 'realpath', path.posix.normalize(dest))
  } catch (e) {
    throw Error('远程目标目录不存在或无法访问：' + dest)
  }
  const st = await lstatRemoteOrNull(sftp, real)
  if (!st || !attrsIsDir(st)) throw Error('远程目标不是目录：' + dest)
  return real
}
async function resolveLocalDest(dest) {
  if (typeof dest !== 'string' || !dest.trim()) throw Error('本地目标目录无效')
  if (!path.isAbsolute(dest)) throw Error('本地目标目录必须是绝对路径')
  let real
  try {
    real = await fsp.realpath(dest)
  } catch {
    throw Error('本地目标目录不存在：' + dest)
  }
  let st
  try {
    st = await fsp.stat(real)
  } catch {
    throw Error('本地目标目录不存在：' + real)
  }
  if (!st.isDirectory()) throw Error('本地目标不是目录：' + dest)
  return real
}

async function inspectLocalTarget(root, rel) {
  const parts = rel.split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i])
    const st = await lstatLocalOrNull(cur)
    if (!st) break
    if (st.isSymbolicLink()) throw Error('目标路径包含软链接：' + rel)
    if (!st.isDirectory()) throw Error('目标路径中的同名项不是目录：' + rel)
  }
  const target = localChild(root, rel)
  const st = await lstatLocalOrNull(target)
  if (!st) return { target, exists: false }
  if (st.isSymbolicLink()) throw Error('拒绝写入软链接目标：' + rel)
  if (st.isDirectory()) throw Error('目标位置存在同名目录，无法写入文件：' + rel)
  if (!st.isFile()) throw Error('目标已存在且不是普通文件：' + rel)
  return { target, exists: true }
}
async function inspectRemoteTarget(sftp, root, rel) {
  const parts = rel.split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.posix.join(cur, parts[i])
    const st = await lstatRemoteOrNull(sftp, cur)
    if (!st) break
    if (attrsIsSymlink(st)) throw Error('目标路径包含软链接：' + rel)
    if (!attrsIsDir(st)) throw Error('目标路径中的同名项不是目录：' + rel)
  }
  const target = remoteChild(root, rel)
  const st = await lstatRemoteOrNull(sftp, target)
  if (!st) return { target, exists: false }
  if (attrsIsSymlink(st)) throw Error('拒绝写入软链接目标：' + rel)
  if (attrsIsDir(st)) throw Error('目标位置存在同名目录，无法写入文件：' + rel)
  if (!attrsIsFile(st)) throw Error('目标已存在且不是普通文件：' + rel)
  return { target, exists: true }
}

async function ensureLocalDir(root, relDir, cache) {
  if (!relDir) return
  let cur = root
  for (const seg of relDir.split('/')) {
    cur = path.join(cur, seg)
    if (cache.has(cur)) continue
    const st = await lstatLocalOrNull(cur)
    if (st) {
      if (st.isSymbolicLink()) throw Error('目标路径包含软链接：' + relDir)
      if (!st.isDirectory()) throw Error('目标路径中的同名项不是目录：' + relDir)
    } else {
      try {
        await fsp.mkdir(cur)
      } catch (e) {
        if (e.code !== 'EEXIST') throw Error('无法创建本地目录 ' + cur + '：' + cleanError(e))
        const again = await lstatLocalOrNull(cur)
        if (!again || again.isSymbolicLink() || !again.isDirectory())
          throw Error('目标路径中的同名项不是目录：' + relDir)
      }
    }
    cache.add(cur)
  }
}
async function ensureRemoteDir(sftp, root, relDir, cache) {
  if (!relDir) return
  let cur = root
  for (const seg of relDir.split('/')) {
    cur = path.posix.join(cur, seg)
    if (cache.has(cur)) continue
    let st = await lstatRemoteOrNull(sftp, cur)
    if (st) {
      if (attrsIsSymlink(st)) throw Error('目标路径包含软链接：' + relDir)
      if (!attrsIsDir(st)) throw Error('目标路径中的同名项不是目录：' + relDir)
    } else {
      try {
        await sftpCall(sftp, 'mkdir', cur)
      } catch (e) {
        const again = await lstatRemoteOrNull(sftp, cur).catch(() => null)
        if (!again || attrsIsSymlink(again) || !attrsIsDir(again))
          throw Error('无法创建远程目录 ' + cur + '：' + cleanError(e))
      }
    }
    cache.add(cur)
  }
}

function meter(onBytes) {
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        onBytes(chunk.length)
        callback(null, chunk)
      } catch (e) {
        callback(e)
      }
    },
  })
}
async function pump(rs, ws, onBytes, job) {
  try {
    await pipeline(rs, meter(onBytes), ws, { signal: job.abort.signal })
  } catch (e) {
    if (job.canceled || e?.name === 'AbortError' || e?.code === 'ABORT_ERR') throw new CancelError()
    throw e
  }
  checkCancel(job)
}

function conflictError(rel) {
  return Error('目标已存在同名文件（默认不覆盖）：' + rel)
}

async function uploadOne(sftp, item, destRoot, overwrite, job, onBytes) {
  checkCancel(job)
  const target = remoteChild(destRoot, item.rel)
  const dirRel = item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : ''
  await ensureRemoteDir(sftp, destRoot, dirRel, job.remoteDirs)
  await inspectRemoteTarget(sftp, destRoot, item.rel)
  const base = path.posix.basename(target)
  const tmp = path.posix.join(
    path.posix.dirname(target),
    '.' + base + '.' + randomUUID().slice(0, 8) + '.evident-partial',
  )
  try {
    const rs = fs.createReadStream(item.source, { flags: 'r' })
    const ws = sftp.createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
    await pump(rs, ws, onBytes, job)
    checkCancel(job)
    const st = await lstatRemoteOrNull(sftp, target)
    if (st) {
      if (attrsIsSymlink(st)) throw Error('拒绝写入软链接目标：' + item.rel)
      if (attrsIsDir(st)) throw Error('目标位置存在同名目录，无法写入文件：' + item.rel)
      if (!attrsIsFile(st)) throw Error('目标已存在且不是普通文件：' + item.rel)
      if (!overwrite) throw conflictError(item.rel)
    }
    try {
      await sftpCall(sftp, 'rename', tmp, target)
    } catch (e) {
      if (!st || !overwrite) throw e
      await sftpCall(sftp, 'unlink', target).catch(() => {})
      await sftpCall(sftp, 'rename', tmp, target)
    }
  } catch (e) {
    await sftpCall(sftp, 'unlink', tmp).catch(() => {})
    throw e
  }
}

async function downloadOne(sftp, item, destRoot, overwrite, job, onBytes) {
  checkCancel(job)
  const target = localChild(destRoot, item.rel)
  const dirRel = item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : ''
  await ensureLocalDir(destRoot, dirRel, job.localDirs)
  await inspectLocalTarget(destRoot, item.rel)
  const base = path.basename(target)
  const tmp = path.join(
    path.dirname(target),
    '.' + base + '.' + randomUUID().slice(0, 8) + '.evident-partial',
  )
  try {
    const rs = sftp.createReadStream(item.source, { flags: 'r' })
    const ws = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
    await pump(rs, ws, onBytes, job)
    checkCancel(job)
    const st = await lstatLocalOrNull(target)
    if (st) {
      if (st.isSymbolicLink()) throw Error('拒绝写入软链接目标：' + item.rel)
      if (st.isDirectory()) throw Error('目标位置存在同名目录，无法写入文件：' + item.rel)
      if (!st.isFile()) throw Error('目标已存在且不是普通文件：' + item.rel)
      if (!overwrite) throw conflictError(item.rel)
    }
    if (overwrite) {
      if (st) {
        try {
          await fsp.rename(tmp, target)
        } catch (e) {
          if (['EPERM', 'EACCES', 'EEXIST'].includes(e.code)) {
            await fsp.unlink(target).catch(() => {})
            await fsp.rename(tmp, target)
          } else throw e
        }
      } else {
        await fsp.rename(tmp, target)
      }
    } else {
      try {
        await fsp.link(tmp, target)
      } catch (e) {
        if (e.code === 'EEXIST') throw conflictError(item.rel)
        await fsp.copyFile(tmp, target, fs.constants.COPYFILE_EXCL)
      }
      await fsp.unlink(tmp)
    }
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {})
    throw e
  }
}

function notifyTransfer(ctx, id, payload) {
  try {
    if (!ctx.win || (typeof ctx.win.isDestroyed === 'function' && ctx.win.isDestroyed())) return
    const wc = ctx.win.webContents
    if (!wc || typeof wc.send !== 'function') return
    wc.send('terminal', { id, sync: { kind: 'transfer', ...payload } })
  } catch {
    // 窗口已关闭时忽略进度通知
  }
}

async function runTransfer(data, ctx) {
  const id = data.id
  const jobId = data.jobId
  if (typeof jobId !== 'string' || !jobId || jobId.length > 120) throw Error('缺少传输任务编号')
  const key = id + ':' + jobId
  if (jobs.has(key)) throw Error('传输任务编号重复')
  const job = {
    key,
    id,
    jobId,
    canceled: false,
    abort: new AbortController(),
    remoteDirs: new Set(),
    localDirs: new Set(),
    filesDone: 0,
  }
  jobs.set(key, job)
  const upload = data.upload === true
  let totalBytes = 0
  let filesTotal = 0
  try {
    if (typeof data.upload !== 'boolean') throw Error('传输方向无效')
    if (!Array.isArray(data.files) || !data.files.length) throw Error('没有要传输的文件')
    if (data.files.some((f) => typeof f !== 'string' || !f.trim())) throw Error('文件列表无效')
    if (typeof data.dest !== 'string' || !data.dest.trim()) throw Error('请选择目标目录')
    const session = ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(id) : null
    if (!session || !session.sftp || !session.name) throw Error('请先连接 SSH')
    if (session.name !== data.remote) throw Error('SSH 主机已改变，已阻止向其他主机传输文件')
    let sftp = session.sftp
    if (typeof ctx.access === 'function') {
      const access = ctx.access(session.name, id)
      if (access && access.io) sftp = access.io
    }
    const settings = loadSettings(ctx.store)
    checkCancel(job)
    notifyTransfer(ctx, id, {
      jobId,
      status: 'scanning',
      upload,
      filesDone: 0,
      filesTotal: 0,
      bytes: 0,
      total: 0,
      current: '',
      speed: 0,
    })
    let scan
    let destRoot
    if (upload) {
      destRoot = await resolveRemoteDest(sftp, data.dest)
      scan = await scanLocal(data.files, settings, job)
    } else {
      destRoot = await resolveLocalDest(data.dest)
      scan = await scanRemote(sftp, data.files, settings, job)
    }
    checkCancel(job)
    if (!scan.items.length)
      throw Error('没有可传输的文件（可能全部被排除规则跳过，可展开“排除规则”调整）')
    checkPlanPaths(scan.items)
    totalBytes = scan.items.reduce((sum, it) => sum + (Number(it.size) || 0), 0)
    filesTotal = scan.items.length
    const conflicts = []
    for (const item of scan.items) {
      checkCancel(job)
      const info = upload
        ? await inspectRemoteTarget(sftp, destRoot, item.rel)
        : await inspectLocalTarget(destRoot, item.rel)
      if (info.exists) conflicts.push(item.rel)
    }
    if (conflicts.length && data.overwrite !== true) {
      throw Error(
        '发现 ' +
          conflicts.length +
          ' 个同名目标，默认拒绝覆盖：' +
          conflicts.slice(0, 3).join('、') +
          (conflicts.length > 3 ? ' 等' : '') +
          '。请确认覆盖后重试。',
      )
    }
    let bytes = 0
    let lastAt = Date.now()
    let lastBytes = 0
    let lastEmit = 0
    let lastSpeed = 0
    let current = ''
    const snapshot = (status, extra = {}) => ({
      jobId,
      status,
      upload,
      filesDone: job.filesDone,
      filesTotal,
      bytes,
      total: totalBytes,
      current,
      speed: lastSpeed,
      skipped: scan.skipped,
      warnings: scan.warnings,
      ...extra,
    })
    const emit = (force, status = 'running', extra = {}) => {
      const now = Date.now()
      if (!force && now - lastEmit < 120) return
      if (now - lastAt >= 50) {
        lastSpeed = Math.max(0, Math.round(((bytes - lastBytes) * 1000) / (now - lastAt)))
        lastAt = now
        lastBytes = bytes
      }
      lastEmit = now
      notifyTransfer(ctx, id, snapshot(status, extra))
    }
    emit(true)
    for (const item of scan.items) {
      checkCancel(job)
      current = item.rel
      emit(true)
      const onBytes = (n) => {
        bytes += n
        emit(false)
      }
      if (upload) await uploadOne(sftp, item, destRoot, data.overwrite === true, job, onBytes)
      else await downloadOne(sftp, item, destRoot, data.overwrite === true, job, onBytes)
      job.filesDone++
      emit(true)
    }
    checkCancel(job)
    current = ''
    lastSpeed = 0
    const summary = {
      jobId,
      upload,
      files: filesTotal,
      bytes,
      skipped: scan.skipped,
      warnings: scan.warnings,
    }
    notifyTransfer(ctx, id, snapshot('done', { speed: 0, bytes, filesDone: filesTotal, current: '' }))
    return summary
  } catch (e) {
    const canceled = job.canceled || e?.code === 'ECANCELED'
    if (canceled) {
      notifyTransfer(ctx, id, {
        jobId,
        status: 'canceled',
        upload,
        filesDone: job.filesDone,
        filesTotal,
        bytes: 0,
        total: totalBytes,
        current: '',
        speed: 0,
        error: '传输已取消',
      })
      const err = Error('传输已取消')
      err.code = 'ECANCELED'
      throw err
    }
    const message = cleanError(e)
    notifyTransfer(ctx, id, {
      jobId,
      status: 'failed',
      upload,
      filesDone: job.filesDone,
      filesTotal,
      bytes: 0,
      total: totalBytes,
      current: '',
      speed: 0,
      error: message,
    })
    throw Error(message)
  } finally {
    jobs.delete(key)
  }
}

function normalizeConfigInput(input, existing) {
  const src = input && typeof input === 'object' ? input : {}
  const base = existing && typeof existing === 'object' ? existing : {}
  const merged = { ...base, ...src }
  const host = validateHost(merged.host)
  const username = validateUsername(merged.username)
  const port = validatePort(merged.port)
  const identity = merged.identity ? textValue(merged.identity, '私钥路径', 1024) : ''
  const local = validateLocalDir(merged.local)
  const folder = validateRemoteDir(merged.folder)
  const nameRaw = typeof merged.name === 'string' ? merged.name.trim() : ''
  if (nameRaw.length > 80 || /[\0\r\n]/.test(nameRaw)) throw Error('配置名称无效')
  const name = nameRaw || username + '@' + host + ':' + port
  return {
    id: base.id || (typeof merged.id === 'string' && merged.id) || randomUUID(),
    name,
    host,
    port,
    username,
    identity,
    local,
    folder,
    remember: merged.remember === true,
    autoReconnect: merged.autoReconnect !== false,
  }
}

async function saveHost(data, ctx) {
  const { store } = ctx
  const configs = loadConfigs(store)
  const input = data.config && typeof data.config === 'object' ? data.config : {}
  const index = input.id ? configs.findIndex((c) => c.id === input.id) : -1
  const existing = index >= 0 ? configs[index] : null
  if (existing) {
    const old = configs[index]
    const next = normalizeConfigInput(input, existing)
    next.remember = next.remember === true
    const oldBinding = bindingFor(old)
    const newBinding = bindingFor(next)
    let warning = ''
    let remember = next.remember
    if (remember && !safeStorage()) {
      remember = false
      warning = '系统安全存储不可用，配置已保存，但未保存凭据。'
    }
    const password = typeof data.password === 'string' ? data.password : ''
    const passphrase = typeof data.passphrase === 'string' ? data.passphrase : ''
    const existingSecret = readSecret(store, next)
    const hasInputSecret = Boolean(password || passphrase)
    const canRemember = remember && (hasInputSecret || Boolean(existingSecret))
    if (remember && !canRemember) {
      remember = false
      warning = warning || '未提供密码或私钥口令，未保存凭据。'
    }
    next.remember = remember
    configs[index] = next
    saveJSON(store, KEY.configs, configs)
    if (remember && hasInputSecret) {
      writeSecret(store, next, {
        password: password || existingSecret?.password || '',
        passphrase: passphrase || existingSecret?.passphrase || '',
      })
    } else if (!remember) {
      cleanupSecret(store, newBinding)
    }
    if (oldBinding !== newBinding) cleanupSecret(store, oldBinding)
    return { config: publicConfig(store, next), configs: listPublic(store), warning }
  }
  const next = normalizeConfigInput(input, null)
  let warning = ''
  let remember = next.remember === true
  if (remember && !safeStorage()) {
    remember = false
    warning = '系统安全存储不可用，配置已保存，但未保存凭据。'
  }
  const password = typeof data.password === 'string' ? data.password : ''
  const passphrase = typeof data.passphrase === 'string' ? data.passphrase : ''
  const hasInputSecret = Boolean(password || passphrase)
  if (remember && !hasInputSecret) {
    remember = false
    warning = warning || '未提供密码或私钥口令，未保存凭据。'
  }
  next.remember = remember
  configs.push(next)
  saveJSON(store, KEY.configs, configs)
  if (remember && hasInputSecret) {
    writeSecret(store, next, { password, passphrase })
  }
  return { config: publicConfig(store, next), configs: listPublic(store), warning }
}

async function deleteHost(data, ctx) {
  const { store } = ctx
  const configId = typeof data.configId === 'string' ? data.configId : ''
  const configs = loadConfigs(store)
  const index = configs.findIndex((c) => c.id === configId)
  if (index < 0) throw Error('配置不存在或已删除')
  const [removed] = configs.splice(index, 1)
  saveJSON(store, KEY.configs, configs)
  cleanupSecret(store, bindingFor(removed))
  const project = loadProject(store, data.id)
  if (project.configId === configId) {
    project.configId = ''
    saveJSON(store, KEY.project(data.id), project)
  }
  return { configs: listPublic(store), mapping: project }
}

async function saveMapping(data, ctx) {
  const { store } = ctx
  const configId = typeof data.configId === 'string' ? data.configId : ''
  const local = validateLocalDir(data.local)
  const folder = validateRemoteDir(data.folder)
  const project = loadProject(store, data.id)
  if (configId) {
    const configs = loadConfigs(store)
    const cfg = configs.find((c) => c.id === configId)
    if (!cfg) throw Error('配置不存在或已删除')
    if (data.local !== undefined) cfg.local = local
    if (data.folder !== undefined) cfg.folder = folder
    saveJSON(store, KEY.configs, configs)
  }
  project.configId = configId
  if (data.local !== undefined) project.local = local
  if (data.folder !== undefined) project.folder = folder
  if (data.autoUpload !== undefined) project.autoUpload = data.autoUpload === true
  saveJSON(store, KEY.project(data.id), project)
  return { mapping: project, configs: listPublic(store) }
}

async function connectHost(data, ctx) {
  const { store } = ctx
  const configs = loadConfigs(store)
  const configId = typeof data.configId === 'string' ? data.configId : ''
  const config = configId ? configs.find((c) => c.id === configId) : null
  if (configId && !config) throw Error('配置不存在，请重新选择')
  const input = data.config && typeof data.config === 'object' ? data.config : null
  const base = config || input || null
  if (!base) throw Error('请先保存主机配置')
  let host, port, username, identity
  try {
    host = validateHost(input?.host || base.host || data.host)
    port = validatePort(input?.port || base.port || data.port || 22)
    username = validateUsername(input?.username || base.username || data.username)
    identity = input?.identity || base.identity || data.identity || ''
    if (identity) identity = textValue(identity, '私钥路径', 1024)
  } catch (e) {
    throw Error(errorMessage(e))
  }
  const bindingCfg = config || { host, port, username, identity }
  const saved = readSecret(store, bindingCfg)
  const vault = loadVault(store)
  const hasVaultEntry = Boolean(vault[bindingFor(bindingCfg)])
  let password = typeof data.password === 'string' ? data.password : ''
  let passphrase = typeof data.passphrase === 'string' ? data.passphrase : ''
  if (identity) {
    if (!passphrase && hasVaultEntry && !saved)
      throw Error('已保存的凭据无法解密，请重新输入私钥口令并连接')
    if (!passphrase && saved) passphrase = saved.passphrase || ''
    password = ''
  } else {
    if (!password && saved) password = saved.password || ''
    passphrase = ''
    if (!password) {
      if (hasVaultEntry)
        throw Error('已保存的凭据无法解密，请重新输入密码并连接')
      throw Error('请输入密码（或使用系统安全存储保存凭据）')
    }
  }
  if (identity) {
    try {
      const st = await fsp.stat(identity)
      if (!st.isFile()) throw Error('私钥路径不是文件')
    } catch (e) {
      throw Error(e && e.message === '私钥路径不是文件' ? e.message : '无法读取私钥文件：' + identity)
    }
  }
  let info
  try {
    info = await ctx.workspace(
      { id: data.id, op: 'connect', host, port, username, password, identity, passphrase },
      ctx,
    )
  } catch (e) {
    throw Error(errorMessage(e, [password, passphrase]))
  }
  if (!info || !info.name) throw Error('SSH 连接未返回有效会话')
  const project = loadProject(store, data.id)
  const mergedLocal = config?.local || project.local || ''
  let mergedFolder = project.folder || config?.folder || ''
  if (config) {
    if (config.folder) mergedFolder = config.folder
  }
  if (!mergedFolder) mergedFolder = info.home || ''
  const mapping = {
    configId: config ? config.id : project.configId || '',
    local: mergedLocal,
    folder: mergedFolder,
    autoUpload: project.autoUpload === true,
  }
  saveJSON(store, KEY.project(data.id), mapping)
  return { info, mapping, config: config ? publicConfig(store, config) : null }
}

async function remoteList(data, ctx, sftp, session) {
  let file = typeof data.path === 'string' && data.path.trim() ? data.path.trim() : session.home || '.'
  if (/[\0\r\n]/.test(file)) throw Error('远程路径无效')
  let dir
  try {
    dir = await sftpCall(sftp, 'realpath', file)
  } catch {
    throw Error('远程目录不存在或无法访问：' + file)
  }
  const st = await lstatRemoteOrNull(sftp, dir)
  if (!st || !attrsIsDir(st)) throw Error('远程路径不是目录：' + file)
  const list = await sftpCall(sftp, 'readdir', dir)
  const entries = []
  for (const ent of Array.isArray(list) ? list : []) {
    const name = ent.filename
    if (!name || name === '.' || name === '..' || /[\\/\0\r\n]/.test(name)) continue
    const attrs = ent.attrs || {}
    if (attrsIsSymlink(attrs) || !attrsIsDir(attrs)) continue
    entries.push({ name, path: path.posix.join(dir, name), dir: true })
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
  const parent = dir === '/' ? '/' : path.posix.dirname(dir)
  return { path: dir, parent, entries }
}

async function handleAction(data, ctx) {
  const { store } = ctx
  const op = data.op
  const id = data.id
  if (!id || typeof id !== 'string') throw Error('缺少项目编号')
  switch (op) {
    case 'bootstrap': {
      const configs = listPublic(store)
      const mapping = loadProject(store, id)
      if (!configs.some((c) => c.id === mapping.configId)) mapping.configId = mapping.configId || ''
      return {
        configs,
        mapping,
        settings: loadSettings(store),
        safeAvailable: Boolean(safeStorage()),
        defaultExcludes: {
          large: [...LARGE_DIRS].sort(),
          keys: ['id_rsa*', 'id_ed25519*', '*.pem', '*.key', '*.ppk', '.env', '.ssh'],
        },
      }
    }
    case 'parseSsh':
      return parseSshCommand(data.text)
    case 'saveHost':
      return saveHost(data, ctx)
    case 'deleteHost':
      return deleteHost(data, ctx)
    case 'connect':
      return connectHost(data, ctx)
    case 'disconnect': {
      await ctx.workspace({ id, op: 'stop' }, ctx)
      return { ok: true }
    }
    case 'saveMapping':
      return saveMapping(data, ctx)
    case 'saveSettings': {
      const settings = normalizeSettings(data.settings)
      saveJSON(store, KEY.settings, settings)
      return { settings }
    }
    case 'setAutoUpload': {
      const project = loadProject(store, id)
      project.autoUpload = data.enabled === true
      saveJSON(store, KEY.project(id), project)
      return { mapping: project }
    }
    case 'pickLocal': {
      if (!ctx.dialog || typeof ctx.dialog.showOpenDialog !== 'function') throw Error('无法打开目录选择器')
      const start = typeof data.start === 'string' && data.start ? data.start : undefined
      const result = await ctx.dialog.showOpenDialog(ctx.win, {
        title: '选择本地目录',
        defaultPath: start,
        properties: ['openDirectory', 'createDirectory'],
      })
      if (!result || result.canceled) return { path: '' }
      return { path: validateLocalDir((result.filePaths && result.filePaths[0]) || '') }
    }
    case 'pickIdentity': {
      if (!ctx.dialog || typeof ctx.dialog.showOpenDialog !== 'function') throw Error('无法打开文件选择器')
      const start = typeof data.start === 'string' && data.start ? start : undefined
      const result = await ctx.dialog.showOpenDialog(ctx.win, {
        title: '选择 SSH 私钥',
        defaultPath: start,
        properties: ['openFile', 'showHiddenFiles'],
      })
      if (!result || result.canceled) return { path: '' }
      return { path: (result.filePaths && result.filePaths[0]) || '' }
    }
    case 'remoteList': {
      const session = ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(id) : null
      if (!session || !session.sftp || !session.name) throw Error('请先连接 SSH')
      let sftp = session.sftp
      if (typeof ctx.access === 'function') {
        const access = ctx.access(session.name, id)
        if (access && access.io) sftp = access.io
      }
      return remoteList(data, ctx, sftp, session)
    }
    case 'transfer':
      return runTransfer(data, ctx)
    case 'cancel': {
      const key = id + ':' + (typeof data.jobId === 'string' ? data.jobId : '')
      const job = jobs.get(key)
      if (!job) return { canceled: false }
      job.canceled = true
      try {
        job.abort.abort()
      } catch {
        // 已结束的任务无需再次中止
      }
      return { canceled: true }
    }
    default:
      throw Error('无效的 SSH/传输操作')
  }
}

async function sync(data, ctx) {
  if (!data || typeof data !== 'object') throw Error('请求数据无效')
  if (!ctx || !ctx.store || !ctx.workspace) throw Error('同步服务未正确初始化')
  return handleAction(data, ctx)
}

module.exports = {
  sync, validateWindowsName, validateRel, localChild, inspectLocalTarget, ensureLocalDir,
}

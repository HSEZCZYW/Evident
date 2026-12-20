'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')
const { randomUUID } = require('node:crypto')

const IS_WIN = process.platform === 'win32'
const projects = new Map()
let cachedPty = null

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function getPty() {
  if (cachedPty) return cachedPty
  try {
    cachedPty = require('node-pty')
    return cachedPty
  } catch (e) {
    throw Error('本地终端需要 node-pty，请先安装依赖并重启应用')
  }
}

function notify(ctx, event) {
  try {
    if (ctx && ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send('terminal', event)
  } catch {}
}

function project(id) {
  let st = projects.get(id)
  if (!st) {
    st = { terminals: new Map(), runs: new Map(), tails: new Map() }
    projects.set(id, st)
  }
  return st
}

function str(v, max = 4000) {
  if (v === undefined || v === null) return ''
  return String(v).slice(0, max)
}

function clampInt(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function safeSegment(v) {
  return String(v ?? 'x').replace(/[^\w.-]/g, '_').slice(0, 80) || 'x'
}

function logBase() {
  return process.env.EVIDENT_RUNNER_TMP || os.tmpdir()
}

function pathDirs() {
  const raw = process.env.PATH || process.env.Path || ''
  return raw
    .split(path.delimiter)
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function findInPath(names) {
  const list = typeof names === 'string' ? [names] : names
  for (const dir of pathDirs()) {
    for (const name of list) {
      const p = path.join(dir, name)
      try {
        if (fs.statSync(p).isFile()) return p
      } catch {}
    }
  }
  return null
}

function existsFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function existsDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function expandTilde(p) {
  const s = String(p || '')
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

function expandLocal(p, base) {
  const s = expandTilde(String(p || '').trim())
  if (!s) return ''
  if (path.isAbsolute(s)) return path.normalize(s)
  return path.resolve(base || os.homedir(), s)
}

function expandRemote(p, home) {
  const s = String(p || '').trim()
  if (s === '~') return home || '/'
  if (s.startsWith('~/')) return path.posix.join(home || '/', s.slice(2))
  return s
}

function psQuote(v) {
  const s = String(v)
  if (/[\0\r\n]/.test(s)) throw Error('路径、参数或环境变量包含换行或控制字符')
  return "'" + s.replace(/'/g, "''") + "'"
}

function posixQuote(v) {
  const s = String(v)
  if (s.includes('\0')) throw Error('路径或参数包含非法字符')
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

function execFileP(file, args, timeout = 5000, options = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', ...options },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
          resolve({ err: err || null, code, stdout: stdout || '', stderr: stderr || '' })
        },
      )
    } catch (err) {
      resolve({ err, code: -1, stdout: '', stderr: String((err && err.message) || err) })
    }
  })
}

function readStore(ctx, key, fallback) {
  try {
    const raw = ctx.store && ctx.store.pref ? ctx.store.pref(key) : ''
    if (!raw) return fallback
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value : fallback
  } catch {
    return fallback
  }
}

function writeStore(ctx, key, value) {
  try {
    if (ctx.store && ctx.store.pref) ctx.store.pref(key, JSON.stringify(value))
  } catch {}
}

const keys = {
  configs: (id) => 'runner:configs:' + id,
  favorites: (id) => 'runner:favs:' + id,
  history: (id) => 'runner:history:' + id,
}

/* ------------------------------------------------------------------ */
/* 参数 / 环境变量 / 配置 清洗                                          */
/* ------------------------------------------------------------------ */

function splitArgs(input) {
  const s = String(input ?? '')
  if (/[\0\r\n]/.test(s)) throw Error('参数中不能包含换行或控制字符')
  const tokens = []
  let cur = ''
  let quote = null
  let has = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"') {
        const next = s[i + 1]
        if (next === '"' || next === '\\') {
          cur += next
          i++
        } else {
          cur += ch
        }
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (ch === '\\') {
      const next = s[i + 1]
      if (next !== undefined && /[\s"'\\]/.test(next)) {
        cur += next
        i++
      } else {
        cur += ch
      }
      has = true
    } else if (/\s/.test(ch)) {
      if (has) {
        tokens.push(cur)
        cur = ''
        has = false
      }
    } else {
      cur += ch
      has = true
    }
  }
  if (quote) throw Error('参数中的引号未闭合')
  if (has) tokens.push(cur)
  return tokens
}

function parseEnv(text) {
  const out = {}
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) throw Error('环境变量格式无效：' + line.slice(0, 40) + '（应为 KEY=VALUE）')
    let val = m[2]
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1)
    }
    if (/[\0\r\n]/.test(val)) throw Error('环境变量值不能包含换行或控制字符：' + m[1])
    out[m[1]] = val
  }
  return out
}

function sanitizeConfig(c) {
  const src = c && typeof c === 'object' ? c : {}
  return {
    configId: str(src.configId, 80) || randomUUID(),
    name: str(src.name, 120),
    remote: str(src.remote, 300),
    script: str(src.script, 2000),
    interpreter: str(src.interpreter, 2000),
    args: str(src.args, 8000),
    cwd: str(src.cwd, 2000),
    gpu: str(src.gpu, 120),
    env: str(src.env, 8000),
    activate: src.activate !== false,
    openLog: !!src.openLog,
    at: new Date().toISOString(),
  }
}

function sanitizeFavorite(f) {
  const src = f && typeof f === 'object' ? f : {}
  const command = str(src.command, 4000)
  if (!command.trim()) throw Error('命令不能为空')
  return {
    favId: str(src.favId, 80) || randomUUID(),
    name: str(src.name, 120) || command.trim().slice(0, 32),
    remote: str(src.remote, 300),
    command,
    at: new Date().toISOString(),
  }
}

/* ------------------------------------------------------------------ */
/* 本地终端 PTY                                                        */
/* ------------------------------------------------------------------ */

function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (existsFile(full)) return full
  return findInPath('powershell.exe') || 'powershell.exe'
}

function cmdExe() {
  return process.env.ComSpec || findInPath('cmd.exe') || 'cmd.exe'
}

function localCwd(candidate) {
  const c = String(candidate || '').trim()
  if (c) {
    try {
      const full = path.resolve(expandTilde(c))
      if (fs.statSync(full).isDirectory()) return full
    } catch {}
  }
  return os.homedir()
}

function killTree(pid, ptyProc) {
  if (!pid) {
    try {
      if (ptyProc) ptyProc.kill()
    } catch {}
    return
  }
  if (IS_WIN) {
    let done = false
    const fallback = () => {
      if (done) return
      done = true
      try {
        if (ptyProc) ptyProc.kill()
      } catch {}
    }
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, fallback)
    } catch {
      fallback()
    }
    setTimeout(fallback, 1200).unref?.()
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        if (ptyProc) ptyProc.kill('SIGTERM')
      } catch {}
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {}
    }, 1500).unref?.()
  }
}

function spawnLocalPty(exe, args, { cols, rows, cwd, env }) {
  const pty = getPty()
  const merged = env || { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  try {
    delete merged.ELECTRON_RUN_AS_NODE
  } catch {}
  return pty.spawn(exe, args, {
    name: 'xterm-256color',
    cols: cols || 100,
    rows: rows || 24,
    cwd,
    env: merged,
  })
}

function finishTerminal(st, ctx, rec, { reason, code }) {
  if (rec.closed) return
  rec.closed = true
  rec.alive = false
  if (st.terminals.get(rec.tabId) === rec) st.terminals.delete(rec.tabId)
  if (!rec.silent) {
    notify(ctx, { id: rec.id, kind: 'runner', type: 'exit', tabId: rec.tabId, code: code ?? null, reason })
  }
}

function closeTerminal(st, tabId, { silent = true } = {}) {
  const rec = st.terminals.get(tabId)
  if (!rec) return
  st.terminals.delete(tabId)
  if (silent) rec.silent = true
  rec.closed = true
  rec.alive = false
  try {
    if (rec.pty) killTree(rec.pid, rec.pty)
    if (rec.channel) {
      try {
        rec.channel.removeAllListeners?.('close')
        rec.channel.removeAllListeners?.('data')
        rec.channel.removeAllListeners?.('error')
      } catch {}
      try {
        rec.channel.close()
      } catch {}
    }
  } catch {}
}

async function spawnTerminal(data, ctx) {
  const { id, tabId } = data
  if (!tabId) throw Error('缺少终端标识')
  const st = project(id)
  if (st.terminals.has(tabId)) closeTerminal(st, tabId)
  const cols = clampInt(data.cols, 20, 400, 100)
  const rows = clampInt(data.rows, 5, 200, 24)
  const shell = data.shell === 'cmd' ? 'cmd' : data.shell === 'ssh' ? 'ssh' : 'powershell'

  if (shell === 'ssh') {
    const remoteName = str(data.remote, 300)
    const session = ctx.sessions && ctx.sessions.get ? ctx.sessions.get(id) : null
    if (!session || !session.client) throw Error(remoteName ? 'SSH 未连接：' + remoteName : '请先连接 SSH')
    if (remoteName && session.name !== remoteName) {
      throw Error('SSH 未连接：' + remoteName + '（当前连接：' + (session.name || '无') + '）')
    }
    const channel = await new Promise((resolve, reject) => {
      try {
        session.client.shell({ term: 'xterm-256color', cols, rows, width: 0, height: 0 }, (err, ch) => {
          if (err) reject(err)
          else resolve(ch)
        })
      } catch (e) {
        reject(e)
      }
    }).catch((e) => {
      throw Error('无法打开 SSH 终端：' + ((e && e.message) || e))
    })
    const rec = {
      id,
      tabId,
      kind: 'ssh',
      shell: 'ssh',
      remote: remoteName,
      channel,
      session,
      decoder: new StringDecoder('utf8'),
      closed: false,
      silent: false,
      alive: true,
    }
    st.terminals.set(tabId, rec)
    channel.on('data', (chunk) => {
      if (rec.closed) return
      const out = rec.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      if (out) notify(ctx, { id, kind: 'runner', type: 'pty', tabId, data: out })
    })
    channel.on('error', () => {})
    channel.on('close', () => {
      if (rec.closed) return
      const tail = rec.decoder.end()
      if (tail) notify(ctx, { id, kind: 'runner', type: 'pty', tabId, data: tail })
      const current = ctx.sessions && ctx.sessions.get ? ctx.sessions.get(id) : null
      const reason = current === session && session.sftp ? 'exit' : 'disconnected'
      finishTerminal(st, ctx, rec, { reason, code: null })
    })
    return {
      tabId,
      shell: 'ssh',
      remote: remoteName,
      title: remoteName ? 'SSH · ' + remoteName : 'SSH',
      cwd: session.home || '',
    }
  }

  const cwd = localCwd(data.cwd)
  let exe
  let args
  if (IS_WIN) {
    if (shell === 'cmd') {
      exe = cmdExe()
      args = ['/Q', '/K', 'chcp 65001>nul']
    } else {
      exe = powershellExe()
      args = ['-NoLogo']
    }
  } else {
    exe = process.env.SHELL || '/bin/bash'
    args = ['-l']
  }
  const proc = spawnLocalPty(exe, args, { cols, rows, cwd })
  const rec = {
    id,
    tabId,
    kind: 'local',
    shell,
    pty: proc,
    pid: proc.pid,
    closed: false,
    silent: false,
    alive: true,
  }
  st.terminals.set(tabId, rec)
  proc.onData((s) => {
    if (rec.closed || !s) return
    notify(ctx, { id, kind: 'runner', type: 'pty', tabId, data: s })
  })
  proc.onExit((ev) => {
    if (rec.closed) return
    finishTerminal(st, ctx, rec, { reason: 'exit', code: ev.exitCode ?? null })
  })
  return { tabId, shell, title: shell === 'cmd' ? 'cmd' : 'PowerShell', cwd }
}

/* ------------------------------------------------------------------ */
/* 解释器探测                                                          */
/* ------------------------------------------------------------------ */

function localPythonInEnv(root) {
  const cands = IS_WIN
    ? [path.join(root, 'Scripts', 'python.exe'), path.join(root, 'python.exe')]
    : [path.join(root, 'bin', 'python'), path.join(root, 'bin', 'python3'), path.join(root, 'python')]
  return cands.find((p) => existsFile(p)) || null
}

function classifyEnvRoot(root) {
  if (existsDir(path.join(root, 'conda-meta'))) return 'conda'
  if (existsFile(path.join(root, 'pyvenv.cfg'))) return 'venv'
  return null
}

function localEnvKind(interp) {
  const dir = path.dirname(path.resolve(interp))
  const base = path.basename(dir).toLowerCase()
  const root = base === 'scripts' || base === 'bin' ? path.dirname(dir) : dir
  const kind = classifyEnvRoot(root)
  if (kind === 'conda') return { kind: 'conda', root }
  if (kind === 'venv') return { kind: 'venv', root }
  if (base === 'scripts' || base === 'bin') {
    if (existsFile(path.join(root, 'Scripts', 'Activate.ps1')) || existsFile(path.join(root, 'bin', 'activate'))) {
      return { kind: 'venv', root }
    }
  }
  return null
}

function findCondaExeFor(root) {
  const cands = [
    path.join(root, 'Scripts', 'conda.exe'),
    path.join(root, 'condabin', 'conda.exe'),
    findInPath('conda.exe'),
    path.join(os.homedir(), 'miniconda3', 'Scripts', 'conda.exe'),
    path.join(os.homedir(), 'anaconda3', 'Scripts', 'conda.exe'),
    path.join(os.homedir(), 'miniforge3', 'Scripts', 'conda.exe'),
    findInPath('conda'),
    '/opt/conda/bin/conda',
  ]
  return cands.find((p) => p && existsFile(p)) || null
}

async function detectLocalInterpreters(folders) {
  const out = []
  const seen = new Set()
  const add = (p, kind, label) => {
    if (!p) return
    let full
    try {
      full = path.resolve(p)
    } catch {
      return
    }
    if (seen.has(full) || !existsFile(full)) return
    seen.add(full)
    const name = kind === 'conda' ? 'Conda · ' + label : kind === 'venv' ? '虚拟环境 · ' + label : 'Python（系统） · ' + full
    out.push({ path: full, kind, label: name, name: label })
  }
  const bases = []
  for (const b of folders || []) {
    if (!b) continue
    try {
      const full = path.resolve(String(b))
      if (!bases.includes(full) && existsDir(full)) bases.push(full)
    } catch {}
  }
  for (const base of bases) {
    for (const name of ['.venv', 'venv', 'env', 'conda']) {
      const root = path.join(base, name)
      const py = localPythonInEnv(root)
      if (py) add(py, 'venv', name + '（' + root + '）')
    }
  }
  const condaExe = IS_WIN
    ? findInPath('conda.exe') ||
      [
        path.join(os.homedir(), 'miniconda3', 'Scripts', 'conda.exe'),
        path.join(os.homedir(), 'anaconda3', 'Scripts', 'conda.exe'),
        path.join(os.homedir(), 'miniforge3', 'Scripts', 'conda.exe'),
      ].find((p) => existsFile(p))
    : findInPath('conda') ||
      [
        path.join(os.homedir(), 'miniconda3', 'bin', 'conda'),
        path.join(os.homedir(), 'anaconda3', 'bin', 'conda'),
        path.join(os.homedir(), 'miniforge3', 'bin', 'conda'),
        '/opt/conda/bin/conda',
      ].find((p) => existsFile(p))
  let envRoots = []
  if (condaExe) {
    const res = await execFileP(condaExe, ['env', 'list', '--json'], 4500)
    if (!res.err && res.stdout) {
      try {
        const json = JSON.parse(res.stdout)
        if (Array.isArray(json.envs)) envRoots = json.envs.filter((x) => typeof x === 'string')
      } catch {}
    }
  }
  if (!envRoots.length) {
    try {
      const txt = await fsp.readFile(path.join(os.homedir(), '.conda', 'environments.txt'), 'utf8')
      envRoots = txt
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    } catch {}
  }
  for (const base of [
    path.join(os.homedir(), 'miniconda3'),
    path.join(os.homedir(), 'anaconda3'),
    path.join(os.homedir(), 'miniforge3'),
    '/opt/conda',
  ]) {
    if (!envRoots.includes(base)) envRoots.push(base)
  }
  for (const root of envRoots.slice(0, 24)) {
    if (!root) continue
    let py = null
    if (IS_WIN) py = existsFile(path.join(root, 'python.exe')) ? path.join(root, 'python.exe') : localPythonInEnv(root)
    else py = existsFile(path.join(root, 'bin', 'python')) ? path.join(root, 'bin', 'python') : localPythonInEnv(root)
    if (py) add(py, 'conda', path.basename(root) + '（' + root + '）')
  }
  const pathNames = IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  for (const dir of pathDirs()) {
    for (const name of pathNames) {
      const p = path.join(dir, name)
      if (IS_WIN && /windowsapps/i.test(p)) continue
      try {
        if (fs.statSync(p).isFile()) add(p, 'system', path.basename(p))
      } catch {}
    }
  }
  const rank = { venv: 0, conda: 1, system: 2 }
  return out
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (rank[a.x.kind] ?? 9) - (rank[b.x.kind] ?? 9) || a.i - b.i)
    .map((v) => v.x)
    .slice(0, 40)
}

function requireRemoteSession(ctx, id, remoteName) {
  const session = ctx.sessions && ctx.sessions.get ? ctx.sessions.get(id) : null
  if (!session || !session.client) throw Error(remoteName ? 'SSH 未连接：' + remoteName : '请先连接 SSH')
  if (remoteName && session.name !== remoteName) {
    throw Error('SSH 未连接：' + remoteName + '（当前连接：' + (session.name || '无') + '）')
  }
  return session
}

function execRemote(session, command, { timeout = 8000, pty = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const chunks = []
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    try {
      const opts = pty ? { pty: { term: 'xterm-256color', cols: 120, rows: 30 } } : {}
      session.client.exec(command, opts, (err, stream) => {
        if (err) {
          finish(reject, Error('SSH 执行失败：' + ((err && err.message) || err)))
          return
        }
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        const decoder = new StringDecoder('utf8')
        let code = null
        const push = (buf) => chunks.push(decoder.write(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))))
        stream.on('data', push)
        if (stream.stderr && typeof stream.stderr.on === 'function') stream.stderr.on('data', push)
        stream.on('error', (e) => finish(reject, Error((e && e.message) || String(e))))
        stream.on('exit', (c) => {
          code = c
        })
        stream.on('close', () => {
          chunks.push(decoder.end())
          finish(resolve, { stdout: chunks.join(''), code: code == null ? 0 : code })
        })
      })
    } catch (e) {
      finish(reject, e)
    }
    timer = setTimeout(() => finish(reject, Error('SSH 命令执行超时')), timeout)
  })
}

async function remoteStat(acc, p) {
  try {
    return await acc.call('stat', p)
  } catch {
    return null
  }
}

async function remoteIsFile(acc, p) {
  const st = await remoteStat(acc, p)
  return !!(st && typeof st.isFile === 'function' && st.isFile())
}

async function remoteIsDir(acc, p) {
  const st = await remoteStat(acc, p)
  return !!(st && typeof st.isDirectory === 'function' && st.isDirectory())
}

async function detectRemoteInterpreters(ctx, id, remoteName, folder) {
  const session = requireRemoteSession(ctx, id, remoteName)
  if (!session.sftp) throw Error('SSH 会话尚未就绪：' + remoteName)
  if (typeof ctx.access !== 'function') throw Error('远程访问组件不可用')
  const acc = ctx.access(remoteName, id)
  const lines = [
    "printf 'EVR_WHICH:'; command -v python3 2>/dev/null || true",
    "printf 'EVR_WHICH:'; command -v python 2>/dev/null || true",
    "printf 'EVR_CONDA:'; command -v conda 2>/dev/null || true",
    "printf 'EVR_ENVS_BEGIN\\n'; (conda env list --json 2>/dev/null || true); printf '\\nEVR_ENVS_END\\n'",
    folder ? 'cd -- ' + posixQuote(folder) + ' 2>/dev/null || true' : 'true',
    'for d in .venv venv env .conda conda; do for p in "$d/bin/python" "$d/bin/python3" "$d/Scripts/python.exe"; do if [ -f "$p" ]; then printf "EVR_VENV:%s\\n" "$PWD/$p"; fi; done; done',
    'for b in "$HOME/miniconda3" "$HOME/anaconda3" "$HOME/miniforge3" "$HOME/mambaforge" /opt/conda; do for p in "$b/bin/python" "$b/envs"/*/bin/python; do if [ -f "$p" ]; then printf "EVR_DIR:%s\\n" "$p"; fi; done; done',
    "printf 'EVR_DONE\\n'",
  ]
  if (folder && /[\0\r\n]/.test(folder)) throw Error('目录路径包含非法字符')
  const cap = await execRemote(session, lines.join('\n'), { timeout: 10000 })
  const text = cap.stdout || ''
  const out = []
  const seen = new Set()
  const posix = path.posix
  const add = (p, kind, label) => {
    if (!p || !p.startsWith('/')) return
    const full = posix.normalize(p)
    if (seen.has(full)) return
    seen.add(full)
    const name = kind === 'conda' ? 'Conda · ' + label : kind === 'venv' ? '虚拟环境 · ' + label : 'Python（远端系统） · ' + full
    out.push({ path: full, kind, label: name, name: label })
  }
  const envMatch = /EVR_ENVS_BEGIN\s*([\s\S]*?)\s*EVR_ENVS_END/.exec(text)
  if (envMatch) {
    try {
      const json = JSON.parse(envMatch[1])
      if (Array.isArray(json.envs)) {
        for (const root of json.envs.filter((x) => typeof x === 'string').slice(0, 20)) {
          const py = posix.join(root, 'bin', 'python')
          if (await remoteIsFile(acc, py)) add(py, 'conda', posix.basename(root) + '（' + root + '）')
        }
      }
    } catch {}
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('EVR_WHICH:')) {
      const p = line.slice('EVR_WHICH:'.length).trim()
      if (p.startsWith('/')) add(p, 'system', '')
    } else if (line.startsWith('EVR_VENV:')) {
      const p = line.slice('EVR_VENV:'.length).trim()
      if (p.startsWith('/')) {
        const isConda = /\/(envs|conda|miniconda3|anaconda3|miniforge3|mambaforge)\//i.test(p)
        add(p, isConda ? 'conda' : 'venv', posix.basename(posix.dirname(posix.dirname(p))) || 'venv')
      }
    } else if (line.startsWith('EVR_DIR:')) {
      const p = line.slice('EVR_DIR:'.length).trim()
      if (p.startsWith('/')) {
        const parent = posix.basename(posix.dirname(posix.dirname(p)))
        add(p, 'conda', (parent === 'envs' ? posix.basename(posix.dirname(p)) : posix.basename(posix.dirname(posix.dirname(p)))) || 'conda')
      }
    }
  }
  const rank = { venv: 0, conda: 1, system: 2 }
  return out
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (rank[a.x.kind] ?? 9) - (rank[b.x.kind] ?? 9) || a.i - b.i)
    .map((v) => v.x)
    .slice(0, 40)
}

async function remoteEnvKind(acc, interp) {
  const m = /^(.*)\/bin\/python[0-9.]*$/.exec(interp)
  if (!m) return null
  const root = m[1]
  if (await remoteIsDir(acc, path.posix.join(root, 'conda-meta'))) return { kind: 'conda', root }
  if (await remoteIsFile(acc, path.posix.join(root, 'pyvenv.cfg'))) return { kind: 'venv', root }
  if (await remoteIsFile(acc, path.posix.join(root, 'bin', 'activate'))) return { kind: 'venv', root }
  return null
}

/* ------------------------------------------------------------------ */
/* 运行脚本构建                                                        */
/* ------------------------------------------------------------------ */

function buildLocalPsScript({ cwd, env, gpu, activation, interp, script, args }) {
  const lines = []
  lines.push("$ErrorActionPreference = 'Continue'")
  lines.push('try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}')
  lines.push('try { $Host.UI.RawUI.WindowTitle = ' + psQuote('Evident · 运行') + ' } catch {}')
  lines.push('Set-Location -LiteralPath ' + psQuote(cwd))
  lines.push("if (-not $env:PYTHONUNBUFFERED) { $env:PYTHONUNBUFFERED = '1' }")
  lines.push("if (-not $env:PYTHONIOENCODING) { $env:PYTHONIOENCODING = 'utf-8' }")
  for (const [k, v] of Object.entries(env)) lines.push('$env:' + k + ' = ' + psQuote(v))
  if (gpu) lines.push('$env:CUDA_VISIBLE_DEVICES = ' + psQuote(gpu))
  if (activation && activation.kind === 'venv') {
    const root = activation.root
    const activate = path.join(root, 'Scripts', 'Activate.ps1')
    if (existsFile(activate)) lines.push('try { . ' + psQuote(activate) + ' } catch {}')
    lines.push('if (-not $env:VIRTUAL_ENV) { $env:VIRTUAL_ENV = ' + psQuote(root) + ' }')
    lines.push('$env:PATH = ' + psQuote(path.join(root, 'Scripts')) + ' + [IO.Path]::PathSeparator + $env:PATH')
  } else if (activation && activation.kind === 'conda') {
    const root = activation.root
    const condaExe = findCondaExeFor(root)
    if (condaExe) {
      lines.push(
        'try { $__evr_hook = (& ' +
          psQuote(condaExe) +
          " 'shell.powershell' 'hook' 2>$null | Out-String); if ($__evr_hook) { Invoke-Expression $__evr_hook }; conda activate " +
          psQuote(root) +
          ' 2>$null } catch {}',
      )
    }
    lines.push('if (-not $env:CONDA_PREFIX) { $env:CONDA_PREFIX = ' + psQuote(root) + ' }')
    lines.push(
      '$env:PATH = ' +
        psQuote(root) +
        ' + [IO.Path]::PathSeparator + ' +
        psQuote(path.join(root, 'Library', 'bin')) +
        ' + [IO.Path]::PathSeparator + ' +
        psQuote(path.join(root, 'Scripts')) +
        ' + [IO.Path]::PathSeparator + ' +
        psQuote(path.join(root, 'bin')) +
        ' + [IO.Path]::PathSeparator + $env:PATH',
    )
  }
  lines.push('& ' + psQuote(interp) + ' ' + psQuote(script) + (args.length ? ' ' + args.map(psQuote).join(' ') : ''))
  lines.push('$__evr_code = $LASTEXITCODE')
  lines.push('if ($null -eq $__evr_code) { $__evr_code = 0 }')
  lines.push('exit $__evr_code')
  return lines.join('\r\n')
}

function buildPosixScript({ cwd, env, gpu, activation, interp, script, args }) {
  const lines = []
  lines.push("export PYTHONUNBUFFERED='1'")
  lines.push("export PYTHONIOENCODING='utf-8'")
  for (const [k, v] of Object.entries(env)) lines.push('export ' + k + '=' + posixQuote(v))
  if (gpu) lines.push('export CUDA_VISIBLE_DEVICES=' + posixQuote(gpu))
  lines.push('cd -- ' + posixQuote(cwd) + ' || exit 1')
  if (activation && activation.kind === 'venv') {
    const root = activation.root
    lines.push('if [ -f ' + posixQuote(root + '/bin/activate') + ' ]; then . ' + posixQuote(root + '/bin/activate') + ' >/dev/null 2>&1 || true; fi')
    lines.push('export PATH=' + posixQuote(root + '/bin') + ':"$PATH"')
  } else if (activation && activation.kind === 'conda') {
    const root = activation.root
    lines.push('export CONDA_PREFIX=' + posixQuote(root))
    lines.push(
      'if command -v conda >/dev/null 2>&1; then __evr_cb="$(conda info --base 2>/dev/null)"; if [ -n "$__evr_cb" ] && [ -f "$__evr_cb/etc/profile.d/conda.sh" ]; then . "$__evr_cb/etc/profile.d/conda.sh" >/dev/null 2>&1 || true; conda activate ' +
        posixQuote(root) +
        ' >/dev/null 2>&1 || true; fi; fi',
    )
    lines.push('export PATH=' + posixQuote(root + '/bin') + ':"$PATH"')
  }
  lines.push('exec ' + [interp, script, ...args].map(posixQuote).join(' '))
  return lines.join('\n')
}

function runHeader({ targetLabel, cfg, interpreter, script, cwd, args, gpu, activation }) {
  const rows = [
    '[Evident] 运行目标: ' + targetLabel,
    '[Evident] 运行配置: ' + (cfg.name || '未命名'),
    '[Evident] 解释器: ' + interpreter,
    '[Evident] 脚本: ' + script,
    '[Evident] 参数: ' + (args.length ? args.map((a) => JSON.stringify(a)).join(' ') : '（无）'),
    '[Evident] 工作目录: ' + cwd,
    '[Evident] GPU: ' + (gpu ? 'CUDA_VISIBLE_DEVICES=' + gpu : '未指定'),
    '[Evident] 环境激活: ' + (activation ? (activation.kind === 'conda' ? 'Conda · ' : 'venv · ') + activation.root : '未激活 / 不适用'),
    '[Evident] 开始时间: ' + new Date().toLocaleString('zh-CN', { hour12: false }),
    '────────────────────────────────────────',
  ]
  return rows.join('\r\n') + '\r\n'
}

function appendLog(rec, text) {
  try {
    if (rec.fd !== null && rec.fd !== undefined) fs.writeSync(rec.fd, String(text))
  } catch {}
}

function emitRunData(ctx, rec, text) {
  if (rec.silent) return
  notify(ctx, { id: rec.id, kind: 'runner', type: 'run', tabId: rec.tabId, data: text })
}

function finalizeRun(ctx, rec, { code, reason }) {
  if (!rec || rec.finished) return
  rec.finished = true
  for (const t of rec.timers || []) {
    try {
      clearTimeout(t)
    } catch {}
  }
  rec.timers = []
  const label = reason === 'stopped' ? '已停止' : code === 0 ? '正常结束' : reason === 'failed' ? '运行失败' : '已结束'
  const codePart = reason === 'stopped' || code === null || code === undefined ? '' : '，退出代码 ' + code
  const footer = '\r\n[Evident] ' + label + codePart + '\r\n'
  if (!rec.silent) {
    appendLog(rec, footer)
    emitRunData(ctx, rec, footer)
    notify(ctx, {
      id: rec.id,
      kind: 'runner',
      type: 'runExit',
      tabId: rec.tabId,
      code: code === undefined ? null : code,
      reason,
      logFile: rec.logFile,
    })
  }
  try {
    if (rec.fd !== null && rec.fd !== undefined) fs.closeSync(rec.fd)
  } catch {}
  rec.fd = null
  const st = projects.get(rec.id)
  if (st && st.runs.get(rec.tabId) === rec) st.runs.delete(rec.tabId)
}

function stopRunJob(ctx, rec) {
  if (!rec || rec.finished) return
  rec.stopped = true
  rec.timers = rec.timers || []
  if (rec.pty) {
    killTree(rec.pid, rec.pty)
    const t = setTimeout(() => {
      if (!rec.finished) {
        try {
          rec.pty.kill()
        } catch {}
        finalizeRun(ctx, rec, { code: null, reason: 'stopped' })
      }
    }, 2600)
    rec.timers.push(t)
  } else if (rec.channel) {
    try {
      rec.channel.write('\x03')
    } catch {}
    rec.timers.push(
      setTimeout(() => {
        try {
          rec.channel.close()
        } catch {}
      }, 900),
    )
    rec.timers.push(
      setTimeout(() => {
        if (!rec.finished) finalizeRun(ctx, rec, { code: null, reason: 'stopped' })
      }, 3600),
    )
  }
}

async function startLocalRun(ctx, id, st, o) {
  const baseRoot = o.localRoot || o.folder || os.homedir()
  let cwd = o.cfg.cwd.trim() ? expandLocal(o.cfg.cwd, baseRoot) : expandLocal('', baseRoot)
  cwd = path.resolve(cwd || baseRoot)
  if (!existsDir(cwd)) throw Error('工作目录不存在：' + cwd)
  const rawScript = expandLocal(o.cfg.script, cwd)
  const scriptPath = path.isAbsolute(rawScript) ? path.normalize(rawScript) : path.resolve(cwd, rawScript)
  if (!existsFile(scriptPath)) throw Error('脚本不存在：' + scriptPath)

  let interp = expandLocal(o.cfg.interpreter, cwd)
  if (!o.cfg.interpreter.trim()) {
    const list = await detectLocalInterpreters([o.localRoot, o.folder, cwd])
    if (!list.length) throw Error('未自动探测到 Python 解释器，请在运行配置中指定解释器')
    interp = list[0].path
  } else if (!path.isAbsolute(interp)) {
    if (/^[\w.+-]+$/.test(interp)) {
      const names = IS_WIN && !/\.(exe|bat|cmd)$/i.test(interp) ? [interp + '.exe', interp] : [interp]
      interp = findInPath(names) || path.resolve(cwd, interp)
    } else {
      interp = path.resolve(cwd, interp)
    }
  }
  if (!existsFile(interp)) throw Error('解释器不存在：' + interp)
  const activation = o.activate ? localEnvKind(interp) : null

  const logDir = path.join(logBase(), 'evident-runner', safeSegment(id))
  await fsp.mkdir(logDir, { recursive: true })
  const logFile = path.join(logDir, safeSegment(o.tabId) + '.log')
  const fd = fs.openSync(logFile, 'w')
  const targetLabel = '本地（本机）'
  const header = runHeader({
    targetLabel,
    cfg: o.cfg,
    interpreter: interp,
    script: scriptPath,
    cwd,
    args: o.args,
    gpu: o.gpu,
    activation,
  })
  const rec = {
    id,
    tabId: o.tabId,
    kind: 'local',
    target: '',
    finished: false,
    stopped: false,
    silent: false,
    fd,
    logFile,
    cols: o.cols,
    rows: o.rows,
    timers: [],
    cfg: o.cfg,
    title: '运行 · ' + (path.basename(scriptPath) || 'python') + ' · 本地',
  }
  st.runs.set(o.tabId, rec)
  try {
    let proc
    if (IS_WIN) {
      const script = buildLocalPsScript({ cwd, env: o.env, gpu: o.gpu, activation, interp, script: scriptPath, args: o.args })
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      if (encoded.length > 28000) throw Error('运行命令过长，请缩短参数或环境变量')
      const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
      proc = spawnLocalPty(
        powershellExe(),
        ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { cols: o.cols, rows: o.rows, cwd, env },
      )
    } else {
      const script = buildPosixScript({ cwd, env: o.env, gpu: o.gpu, activation, interp, script: scriptPath, args: o.args })
      const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
      proc = spawnLocalPty('/bin/bash', ['-lc', script], { cols: o.cols, rows: o.rows, cwd, env })
    }
    rec.pty = proc
    rec.pid = proc.pid
    appendLog(rec, header)
    emitRunData(ctx, rec, header)
    proc.onData((s) => {
      if (rec.finished || !s) return
      appendLog(rec, s)
      emitRunData(ctx, rec, s)
    })
    proc.onExit((ev) => {
      if (rec.finished) return
      const code = ev.exitCode ?? null
      finalizeRun(ctx, rec, { code, reason: rec.stopped ? 'stopped' : code === 0 ? 'exited' : 'failed' })
    })
    return {
      tabId: o.tabId,
      logFile,
      title: rec.title,
      target: '',
      targetLabel,
      interpreter: interp,
      script: scriptPath,
      cwd,
    }
  } catch (e) {
    try {
      fs.closeSync(fd)
    } catch {}
    rec.finished = true
    rec.fd = null
    if (st.runs.get(o.tabId) === rec) st.runs.delete(o.tabId)
    throw Error('启动本地运行失败：' + ((e && e.message) || e))
  }
}

async function startRemoteRun(ctx, id, st, o) {
  const session = requireRemoteSession(ctx, id, o.remoteName)
  if (!session.sftp) throw Error('SSH 会话尚未就绪：' + o.remoteName + '，已取消运行（不会回退到本地）')
  if (typeof ctx.access !== 'function') throw Error('远程访问组件不可用，已取消运行（不会回退到本地）')
  const acc = ctx.access(o.remoteName, id)
  const posix = path.posix
  const home = session.home || '/'
  const baseFolder = o.folder ? expandRemote(o.folder, home) : home
  let cwd = o.cfg.cwd.trim() ? expandRemote(o.cfg.cwd, home) : baseFolder
  if (!cwd.startsWith('/')) cwd = posix.join(baseFolder, cwd)
  cwd = posix.normalize(cwd)
  if (!(await remoteIsDir(acc, cwd))) throw Error('远端工作目录不存在：' + cwd + '（已取消，不会回退本地）')

  let scriptPath = expandRemote(o.cfg.script, home)
  if (!scriptPath.startsWith('/')) scriptPath = posix.join(cwd, scriptPath)
  scriptPath = posix.normalize(scriptPath)
  if (!(await remoteIsFile(acc, scriptPath))) throw Error('远端脚本不存在：' + scriptPath + '（已取消，不会回退本地）')

  let interp = expandRemote(o.cfg.interpreter, home)
  if (!o.cfg.interpreter.trim()) {
    const list = await detectRemoteInterpreters(ctx, id, o.remoteName, baseFolder)
    if (!list.length) throw Error('远端未自动探测到 Python 解释器，请在运行配置中指定（不会回退本地）')
    interp = list[0].path
  } else if (!interp.startsWith('/')) {
    if (/^[\w.+-]+$/.test(interp)) {
      const cap = await execRemote(session, 'command -v -- ' + posixQuote(interp) + ' 2>/dev/null || true', { timeout: 6000 })
      const found = (cap.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.startsWith('/'))
      if (!found) throw Error('远端未找到解释器：' + interp + '（不会回退本地）')
      interp = found
    } else {
      interp = posix.normalize(posix.join(cwd, interp))
    }
  }
  if (!(await remoteIsFile(acc, interp))) throw Error('远端解释器不存在：' + interp + '（已取消，不会回退本地）')
  const activation = o.activate ? await remoteEnvKind(acc, interp) : null

  const script = buildPosixScript({ cwd, env: o.env, gpu: o.gpu, activation, interp, script: scriptPath, args: o.args })
  if (script.length > 100000) throw Error('运行命令过长，请缩短参数或环境变量')

  const logDir = path.join(logBase(), 'evident-runner', safeSegment(id))
  await fsp.mkdir(logDir, { recursive: true })
  const logFile = path.join(logDir, safeSegment(o.tabId) + '.log')
  const fd = fs.openSync(logFile, 'w')
  const targetLabel = 'SSH · ' + o.remoteName + '（远端）'
  const header = runHeader({
    targetLabel,
    cfg: o.cfg,
    interpreter: interp,
    script: scriptPath,
    cwd,
    args: o.args,
    gpu: o.gpu,
    activation,
  })
  const rec = {
    id,
    tabId: o.tabId,
    kind: 'ssh',
    target: o.remoteName,
    finished: false,
    stopped: false,
    silent: false,
    fd,
    logFile,
    cols: o.cols,
    rows: o.rows,
    timers: [],
    cfg: o.cfg,
    session,
    title: '运行 · ' + (posix.basename(scriptPath) || 'python') + ' · SSH ' + o.remoteName,
  }
  st.runs.set(o.tabId, rec)
  try {
    const stream = await new Promise((resolve, reject) => {
      try {
        session.client.exec(
          script,
          { pty: { term: 'xterm-256color', cols: o.cols, rows: o.rows } },
          (err, ch) => (err ? reject(err) : resolve(ch)),
        )
      } catch (e) {
        reject(e)
      }
    })
    rec.channel = stream
    rec.decoder = new StringDecoder('utf8')
    appendLog(rec, header)
    emitRunData(ctx, rec, header)
    const onData = (chunk) => {
      if (rec.finished) return
      const s = rec.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      if (s) {
        appendLog(rec, s)
        emitRunData(ctx, rec, s)
      }
    }
    stream.on('data', onData)
    if (stream.stderr && typeof stream.stderr.on === 'function') stream.stderr.on('data', onData)
    let exitCode = null
    stream.on('exit', (code) => {
      exitCode = typeof code === 'number' ? code : null
    })
    stream.on('error', () => {})
    stream.on('close', () => {
      if (rec.finished) return
      const tail = rec.decoder.end()
      if (tail) {
        appendLog(rec, tail)
        emitRunData(ctx, rec, tail)
      }
      if (rec.stopped) {
        finalizeRun(ctx, rec, { code: null, reason: 'stopped' })
      } else {
        finalizeRun(ctx, rec, { code: exitCode, reason: exitCode === 0 ? 'exited' : 'failed' })
      }
    })
    return {
      tabId: o.tabId,
      logFile,
      title: rec.title,
      target: o.remoteName,
      targetLabel,
      interpreter: interp,
      script: scriptPath,
      cwd,
    }
  } catch (e) {
    try {
      fs.closeSync(fd)
    } catch {}
    rec.finished = true
    rec.fd = null
    if (st.runs.get(o.tabId) === rec) st.runs.delete(o.tabId)
    throw Error('启动远端运行失败：' + ((e && e.message) || e) + '（不会回退本地）')
  }
}

async function runPython(data, ctx) {
  const { id, tabId } = data
  if (!tabId) throw Error('缺少运行标签标识')
  const cfg = sanitizeConfig(data.config || {})
  const st = project(id)
  const prev = st.runs.get(tabId)
  if (prev && !prev.finished) {
    prev.silent = true
    stopRunJob(ctx, prev)
  }
  const target = data.remote !== undefined && data.remote !== null ? String(data.remote) : cfg.remote
  if (cfg.remote && target !== cfg.remote) throw Error('运行目标与配置不一致，已取消')
  const remoteName = target
  const gpu = cfg.gpu.trim()
  if (gpu && !/^\d+(,\d+)*$/.test(gpu)) throw Error('GPU 选择格式无效，应为 0 或 0,1 等形式')
  const env = parseEnv(cfg.env)
  const args = splitArgs(cfg.args)
  if (!cfg.script.trim()) throw Error('未填写脚本路径')
  if (/[\0\r\n]/.test(cfg.script) || /[\0\r\n]/.test(cfg.cwd) || /[\0\r\n]/.test(cfg.interpreter)) {
    throw Error('脚本、解释器或工作目录路径包含换行或控制字符')
  }
  for (const t of args) {
    if (/[\0\r\n]/.test(t)) throw Error('参数包含换行或控制字符')
  }
  const cols = clampInt(data.cols, 40, 400, 120)
  const rows = clampInt(data.rows, 8, 200, 30)
  const o = {
    tabId,
    cfg,
    remoteName,
    env,
    args,
    gpu,
    activate: cfg.activate !== false,
    cols,
    rows,
    folder: str(data.folder, 2000),
    localRoot: str(data.local, 2000),
  }
  if (remoteName) return startRemoteRun(ctx, id, st, o)
  return startLocalRun(ctx, id, st, o)
}

/* ------------------------------------------------------------------ */
/* GPU 监控                                                            */
/* ------------------------------------------------------------------ */

function num(v) {
  const n = Number.parseFloat(String(v).trim())
  return Number.isFinite(n) ? n : null
}

function parseGpuCsv(text) {
  const gpus = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    const parts = s.split(',').map((x) => x.trim())
    if (parts.length < 7) continue
    const index = Number.parseInt(parts[0], 10)
    if (!Number.isFinite(index)) continue
    gpus.push({
      index,
      name: parts[1],
      uuid: parts[2],
      memUsed: num(parts[3]),
      memTotal: num(parts[4]),
      util: num(parts[5]),
      temp: num(parts[6]),
      processes: [],
    })
  }
  return gpus
}

function attachProcesses(gpus, text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    const parts = s.split(',').map((x) => x.trim())
    if (parts.length < 4) continue
    const gpu = gpus.find((g) => g.uuid === parts[0])
    if (!gpu) continue
    gpu.processes.push({
      pid: Number.parseInt(parts[1], 10) || null,
      name: parts.slice(2, -1).join(',') || parts[2],
      memUsed: num(parts[parts.length - 1]),
    })
  }
}

async function gpuLocal() {
  const query = [
    '--query-gpu=index,name,uuid,memory.used,memory.total,utilization.gpu,temperature.gpu',
    '--format=csv,noheader,nounits',
  ]
  const smi = IS_WIN ? findInPath('nvidia-smi.exe') || 'nvidia-smi' : 'nvidia-smi'
  const r = await execFileP(smi, query, 6000)
  if (r.err) {
    if (r.err.code === 'ENOENT') {
      return { available: false, gpus: [], reason: '本机未检测到 nvidia-smi（可能未安装 NVIDIA 显卡驱动）', target: '', targetLabel: '本地（本机）' }
    }
    const detail = (r.stderr || r.stdout || r.err.message || '').split(/\r?\n/).find(Boolean) || '未知错误'
    return { available: false, gpus: [], reason: 'nvidia-smi 执行失败：' + String(detail).slice(0, 160), target: '', targetLabel: '本地（本机）' }
  }
  const gpus = parseGpuCsv(r.stdout)
  if (!gpus.length) {
    return { available: false, gpus: [], reason: 'nvidia-smi 未返回 GPU 信息', target: '', targetLabel: '本地（本机）' }
  }
  const p = await execFileP(smi, ['--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits'], 6000)
  if (!p.err) attachProcesses(gpus, p.stdout)
  return { available: true, gpus, at: Date.now(), target: '', targetLabel: '本地（本机）' }
}

async function gpuRemote(ctx, id, remoteName) {
  const session = requireRemoteSession(ctx, id, remoteName)
  const cmd = [
    'if ! command -v nvidia-smi >/dev/null 2>&1; then printf "__EVR_NO_SMI__\\n"; exit 0; fi',
    "nvidia-smi --query-gpu=index,name,uuid,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || printf '__EVR_SMI_FAIL__\\n'",
    "printf '__EVR_SPLIT__\\n'",
    'nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true',
  ].join('\n')
  const cap = await execRemote(session, cmd, { timeout: 8000 })
  const out = cap.stdout || ''
  const targetLabel = 'SSH · ' + remoteName
  if (out.includes('__EVR_NO_SMI__')) {
    return { available: false, gpus: [], reason: '远端未检测到 nvidia-smi（可能未安装 NVIDIA 驱动）', target: remoteName, targetLabel }
  }
  if (out.includes('__EVR_SMI_FAIL__')) {
    return { available: false, gpus: [], reason: '远端 nvidia-smi 执行失败（驱动或权限问题）', target: remoteName, targetLabel }
  }
  const [gpuPart, procPart] = out.split('__EVR_SPLIT__')
  const gpus = parseGpuCsv(gpuPart)
  if (!gpus.length) {
    return { available: false, gpus: [], reason: '远端 nvidia-smi 未返回 GPU 信息', target: remoteName, targetLabel }
  }
  attachProcesses(gpus, procPart || '')
  return { available: true, gpus, at: Date.now(), target: remoteName, targetLabel }
}

/* ------------------------------------------------------------------ */
/* 日志实时跟踪                                                        */
/* ------------------------------------------------------------------ */

function stopTail(st, tabId) {
  const rec = st.tails.get(tabId)
  if (!rec) return
  rec.closed = true
  if (rec.timer) clearInterval(rec.timer)
  st.tails.delete(tabId)
}

async function tailSize(rec) {
  if (rec.remote) {
    const st = await rec.acc.call('stat', rec.file)
    return Number(st.size) || 0
  }
  const st = await fsp.stat(rec.file)
  return st.size
}

async function tailRead(rec, offset, length) {
  if (rec.remote) {
    const handle = await rec.acc.call('open', rec.file, 'r')
    try {
      const buf = Buffer.alloc(length)
      const n = await rec.acc.call('read', handle, buf, 0, length, offset)
      return buf.subarray(0, Number(n) || 0)
    } finally {
      try {
        await rec.acc.call('close', handle)
      } catch {}
    }
  }
  const fh = await fsp.open(rec.file, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, offset)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

async function tailStart(data, ctx) {
  const { id, tabId } = data
  if (!tabId) throw Error('缺少日志标签标识')
  const st = project(id)
  stopTail(st, tabId)
  const remoteName = str(data.remote, 300)
  let file = str(data.file, 3000).trim()
  if (!file) throw Error('未指定日志文件')
  if (/[\0\r\n]/.test(file)) throw Error('日志路径包含非法字符')
  let session = null
  let acc = null
  if (remoteName) {
    session = requireRemoteSession(ctx, id, remoteName)
    if (!session.sftp) throw Error('SSH 会话尚未就绪：' + remoteName)
    if (typeof ctx.access !== 'function') throw Error('远程访问组件不可用')
    acc = ctx.access(remoteName, id)
    const home = session.home || '/'
    const base = data.folder ? expandRemote(str(data.folder, 2000), home) : home
    file = expandRemote(file, home)
    if (!file.startsWith('/')) file = path.posix.join(base, file)
    file = path.posix.normalize(file)
  } else {
    const base = str(data.local, 2000) || str(data.folder, 2000) || os.homedir()
    file = expandLocal(file, base)
    file = path.resolve(file)
  }
  const rec = {
    id,
    tabId,
    remote: remoteName,
    file,
    acc,
    session,
    offset: 0,
    first: true,
    busy: false,
    closed: false,
    timer: null,
    decoder: new StringDecoder('utf8'),
    lastError: '',
  }
  st.tails.set(tabId, rec)
  const send = (ev) => {
    if (rec.closed) return
    notify(ctx, { id, kind: 'runner', type: 'tail', tabId, ...ev })
  }
  const step = async () => {
    if (rec.closed || rec.busy) return
    rec.busy = true
    try {
      let size
      try {
        size = await tailSize(rec)
      } catch {
        if (!rec.closed && rec.lastError !== 'missing') {
          rec.lastError = 'missing'
          send({ error: '日志文件不存在或暂不可读，等待中…' })
        }
        return
      }
      if (!Number.isFinite(size)) return
      if (rec.first) {
        rec.first = false
        rec.offset = size > 256 * 1024 ? size - 64 * 1024 : 0
      }
      if (size < rec.offset) rec.offset = 0
      if (size > rec.offset) {
        const want = Math.min(size - rec.offset, 256 * 1024)
        let buf
        try {
          buf = await tailRead(rec, rec.offset, want)
        } catch {
          if (!rec.closed && rec.lastError !== 'read') {
            rec.lastError = 'read'
            send({ error: '日志读取失败，稍后重试' })
          }
          return
        }
        if (buf && buf.length) {
          rec.offset += buf.length
          rec.lastError = ''
          const text = rec.decoder.write(buf)
          if (text) send({ text })
        }
      } else {
        rec.lastError = ''
      }
    } catch {
      if (!rec.closed && rec.lastError !== 'err') {
        rec.lastError = 'err'
        send({ error: '日志跟踪失败，已停止' })
      }
    } finally {
      rec.busy = false
    }
  }
  await step()
  if (!rec.closed) {
    rec.timer = setInterval(step, 650)
    if (rec.timer.unref) rec.timer.unref()
  }
  return { tabId, file, remote: remoteName }
}

/* ------------------------------------------------------------------ */
/* 清理                                                                */
/* ------------------------------------------------------------------ */

function cleanupProject(id) {
  const st = projects.get(id)
  if (!st) return
  projects.delete(id)
  for (const rec of [...st.terminals.values()]) closeTerminal(st, rec.tabId, { silent: true })
  for (const rec of [...st.runs.values()]) {
    rec.silent = true
    stopRunJob(null, rec)
  }
  for (const rec of [...st.tails.values()]) {
    rec.closed = true
    if (rec.timer) clearInterval(rec.timer)
  }
  st.terminals.clear()
  st.runs.clear()
  st.tails.clear()
}

function disposeRunners() {
  for (const id of [...projects.keys()]) {
    try {
      cleanupProject(id)
    } catch {}
  }
  projects.clear()
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

async function runner(data, ctx) {
  const d = data && typeof data === 'object' ? data : {}
  const { id, op } = d
  ctx = ctx || {}
  if (!op) throw Error('无效的终端操作')
  if (id === undefined || id === null || id === '') throw Error('缺少项目标识')

  switch (op) {
    case 'init': {
      return {
        configs: readStore(ctx, keys.configs(id), []),
        favorites: readStore(ctx, keys.favorites(id), []),
        history: readStore(ctx, keys.history(id), []),
      }
    }
    case 'interpreters': {
      const remoteName = str(d.remote, 300)
      const folder = str(d.folder, 2000)
      const local = str(d.local, 2000)
      if (remoteName) {
        const interpreters = await detectRemoteInterpreters(ctx, id, remoteName, folder)
        return { interpreters, target: remoteName }
      }
      const interpreters = await detectLocalInterpreters([local, folder])
      return { interpreters, target: '' }
    }
    case 'saveConfig': {
      const list = readStore(ctx, keys.configs(id), [])
      const cfg = sanitizeConfig(d.config || {})
      const i = list.findIndex((c) => c && c.configId === cfg.configId)
      if (i >= 0) list[i] = cfg
      else list.push(cfg)
      writeStore(ctx, keys.configs(id), list)
      return { config: cfg, configs: list }
    }
    case 'deleteConfig': {
      const list = readStore(ctx, keys.configs(id), []).filter((c) => c && c.configId !== d.configId)
      writeStore(ctx, keys.configs(id), list)
      return { configs: list }
    }
    case 'saveFavorite': {
      const list = readStore(ctx, keys.favorites(id), [])
      const fav = sanitizeFavorite(d.favorite || {})
      const i = list.findIndex((f) => f && f.favId === fav.favId)
      if (i >= 0) list[i] = fav
      else list.push(fav)
      writeStore(ctx, keys.favorites(id), list)
      return { favorite: fav, favorites: list }
    }
    case 'deleteFavorite': {
      const list = readStore(ctx, keys.favorites(id), []).filter((f) => f && f.favId !== d.favId)
      writeStore(ctx, keys.favorites(id), list)
      return { favorites: list }
    }
    case 'historyAdd': {
      const list = readStore(ctx, keys.history(id), [])
      const src = d.entry && typeof d.entry === 'object' ? d.entry : {}
      const text = str(src.text, 4000).trim()
      if (!text) return { history: list }
      const entry = {
        text,
        remote: str(src.remote, 300),
        source: str(src.source, 40),
        at: new Date().toISOString(),
      }
      const first = list[0]
      if (!first || first.text !== entry.text || (first.remote || '') !== entry.remote) list.unshift(entry)
      const next = list.slice(0, 100)
      writeStore(ctx, keys.history(id), next)
      return { history: next }
    }
    case 'historyClear': {
      writeStore(ctx, keys.history(id), [])
      return { history: [] }
    }
    case 'pick': {
      if (!ctx.dialog || !ctx.dialog.showOpenDialog) throw Error('文件选择器不可用')
      const kind = d.kind === 'dir' ? 'dir' : 'file'
      const options = {
        title: str(d.title, 120) || '选择',
        properties: kind === 'dir' ? ['openDirectory'] : ['openFile'],
      }
      if (kind === 'file') {
        options.filters = [
          { name: 'Python 脚本', extensions: ['py'] },
          { name: '所有文件', extensions: ['*'] },
        ]
      }
      const res = await ctx.dialog.showOpenDialog(ctx.win, options)
      return res && !res.canceled && res.filePaths && res.filePaths[0] ? res.filePaths[0] : ''
    }
    case 'spawn':
      return spawnTerminal(d, ctx)
    case 'input': {
      const st = project(id)
      const rec = st.terminals.get(d.tabId) || st.runs.get(d.tabId)
      if (!rec) return false
      const text = str(d.data, 200000)
      try {
        if (rec.pty) rec.pty.write(text)
        else if (rec.channel && !rec.finished) rec.channel.write(text)
        else return false
        return true
      } catch {
        return false
      }
    }
    case 'resize': {
      const st = project(id)
      const cols = clampInt(d.cols, 10, 500, 100)
      const rows = clampInt(d.rows, 4, 300, 30)
      const term = st.terminals.get(d.tabId)
      if (term) {
        try {
          if (term.pty) term.pty.resize(cols, rows)
          else if (term.channel && typeof term.channel.setWindow === 'function') term.channel.setWindow(rows, cols, 0, 0)
        } catch {}
        return true
      }
      const run = st.runs.get(d.tabId)
      if (run && run.pty && !run.finished) {
        try {
          run.pty.resize(cols, rows)
        } catch {}
        return true
      }
      return false
    }
    case 'closeTab': {
      closeTerminal(project(id), d.tabId, { silent: true })
      return true
    }
    case 'closeRun': {
      const st = project(id)
      const rec = st.runs.get(d.tabId)
      if (rec && !rec.finished) {
        rec.silent = true
        stopRunJob(ctx, rec)
      }
      return true
    }
    case 'run':
      return runPython(d, ctx)
    case 'stopRun': {
      const st = project(id)
      const rec = st.runs.get(d.tabId)
      if (rec && !rec.finished) stopRunJob(ctx, rec)
      return true
    }
    case 'gpu': {
      const remoteName = str(d.remote, 300)
      if (remoteName) return gpuRemote(ctx, id, remoteName)
      return gpuLocal()
    }
    case 'tailStart':
      return tailStart(d, ctx)
    case 'tailStop': {
      stopTail(project(id), d.tabId)
      return true
    }
    case 'cleanup': {
      cleanupProject(id)
      return true
    }
    default:
      throw Error('无效的终端操作：' + String(op))
  }
}

module.exports = { runner, disposeRunners }

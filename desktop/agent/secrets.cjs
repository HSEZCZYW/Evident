'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

// The Windows CLI can run without a GUI session. Keep old safeStorage files
// readable and tag new DPAPI files so both entry points select the same reader.
const winHeader = Buffer.from('Evident-DPAPI-v1\0')
function windowsKey(operation, input) {
  const method = operation === 'save' ? 'Protect' : 'Unprotect'
  const command = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$result=[Security.Cryptography.ProtectedData]::' + method +
      '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';')
  return new Promise((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const fail = () => reject(Error('Windows 用户密钥' + (operation === 'save' ? '加密' : '解密') + '失败'))
    let result = ''
    child.once('error', fail)
    child.stdin.once('error', fail)
    child.stdout.on('data', data => { result += data.toString('ascii') })
    child.once('close', code => {
      const bytes = Buffer.from(result, 'base64')
      if (code !== 0 || !bytes.length || bytes.toString('base64') !== result) return fail()
      resolve(bytes)
    })
    child.stdin.end(input.toString('base64'))
  })
}

function redact(text) {
  return String(text || '')
    .replace(/\bsk-[\w-]{8,}/gi, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(
      /\b(api[_-]?key|authorization|secret|token|access[_-]?token|refresh[_-]?token|password|passwd|credential|credentials|client[_-]?secret)(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[redacted]',
    )
    .replace(/\b(ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted]')
}

function keyFile(userData, provider) {
  if (!userData || !path.isAbsolute(userData)) throw Error('用户目录无效')
  const name = String(provider || '').replace(/[^a-z0-9_-]/gi, '')
  if (!name) throw Error('模型提供方无效')
  return path.join(userData, 'agent-keys', name + '.bin')
}

function safeStorage() {
  try {
    const electron = require('electron')
    return electron && electron.safeStorage ? electron.safeStorage : null
  } catch {
    return null
  }
}

function desktopKey(op, userData, provider, key) {
  if (!path.isAbsolute(userData)) throw Error('用户目录无效')
  let electron
  try {
    electron = require('electron')
  } catch {}
  if (typeof electron !== 'string') throw Error('系统加密服务不可用')
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Select the profile before Electron initializes safeStorage, not on first IPC.
    const child = spawn(electron, ['--user-data-dir=' + userData, path.join(__dirname, 'key-worker.cjs')], {
      env, windowsHide: true, timeout: 12000, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let response
    child.once('message', (message) => { response = message })
    child.once('error', () => reject(Error('无法启动系统加密服务')))
    child.once('close', (code) => {
      if (code === 0 && response?.ok) resolve(response.value)
      else reject(Error('系统加密服务无法完成密钥操作（' + (response ? '处理失败' : '进程未响应') + '，退出码 ' + code + '）'))
    })
    child.send({ op, userData, provider, key }, (error) => {
      if (error) reject(Error('无法连接系统加密服务'))
    })
  })
}

async function encryptionReady() {
  const api = safeStorage()
  if (!api) return false
  if (typeof api.isAsyncEncryptionAvailable === 'function') return api.isAsyncEncryptionAvailable()
  if (typeof api.isEncryptionAvailable === 'function') return api.isEncryptionAvailable()
  return false
}

async function saveKey(userData, provider, key) {
  const value = String(key || '').trim()
  if (!value) throw Error('请填写 API Key')
  const file = keyFile(userData, provider)
  let encrypted
  if (process.platform === 'win32' && !process.versions.electron) {
    encrypted = Buffer.concat([winHeader, await windowsKey('save', Buffer.from(value))])
  } else {
    if (!process.versions.electron) return desktopKey('save', userData, provider, value)
    if (!(await encryptionReady())) throw Error('系统加密服务不可用')
    const api = safeStorage()
    encrypted = typeof api.encryptStringAsync === 'function'
      ? await api.encryptStringAsync(value)
      : api.encryptString(value)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.' + require('node:crypto').randomUUID()
  try {
    fs.writeFileSync(temp, encrypted, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return { saved: true, provider }
}

async function readKey(userData, provider) {
  const file = keyFile(userData, provider)
  if (!fs.existsSync(file)) return ''
  const raw = fs.readFileSync(file)
  if (raw.subarray(0, winHeader.length).equals(winHeader)) {
    if (process.platform !== 'win32') throw Error('请在原 Windows 用户下读取密钥')
    return (await windowsKey('read', raw.subarray(winHeader.length))).toString('utf8')
  }
  if (!process.versions.electron) return desktopKey('read', userData, provider)
  if (!(await encryptionReady())) throw Error('系统加密服务不可用')
  const api = safeStorage()
  if (typeof api.decryptStringAsync === 'function') return (await api.decryptStringAsync(raw)).result
  return api.decryptString(raw)
}

function hasKey(userData, provider) {
  try {
    return fs.existsSync(keyFile(userData, provider))
  } catch {
    return false
  }
}

async function clearKey(userData, provider) {
  const file = keyFile(userData, provider)
  if (fs.existsSync(file)) fs.unlinkSync(file)
  return { cleared: true }
}

module.exports = { redact, saveKey, readKey, hasKey, clearKey, keyFile, desktopKey }

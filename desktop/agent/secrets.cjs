'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

function redact(text) {
  return String(text || '')
    .replace(/\bsk-[\w-]{8,}/gi, '[redacted]')
    .replace(/Bearer\s+\S+/gi, '[redacted]')
    .replace(/(api[_-]?key|authorization|secret)\s*[:=]\s*\S+/gi, '$1=[redacted]')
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
  let electron
  try {
    electron = require('electron')
  } catch {}
  if (typeof electron !== 'string') throw Error('系统加密服务不可用')
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron, [path.join(__dirname, 'key-worker.cjs')], {
      env, windowsHide: true, timeout: 12000, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let response
    child.once('message', (message) => { response = message })
    child.once('error', () => reject(Error('无法启动系统加密服务')))
    child.once('close', (code) => {
      if (code === 0 && response?.ok) resolve(response.value)
      else reject(Error('系统加密服务无法完成密钥操作'))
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
  if (!process.versions.electron) return desktopKey('save', userData, provider, value)
  if (!(await encryptionReady())) throw Error('系统加密服务不可用')
  const api = safeStorage()
  const file = keyFile(userData, provider)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const encrypted =
    typeof api.encryptStringAsync === 'function'
      ? await api.encryptStringAsync(value)
      : api.encryptString(value)
  fs.writeFileSync(file, encrypted)
  return { saved: true, provider }
}

async function readKey(userData, provider) {
  const file = keyFile(userData, provider)
  if (!fs.existsSync(file)) return ''
  if (!process.versions.electron) return desktopKey('read', userData, provider)
  if (!(await encryptionReady())) throw Error('系统加密服务不可用')
  const api = safeStorage()
  const raw = fs.readFileSync(file)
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

'use strict'

const MAX_SYNC_MINUTES = 35791
const RUNTIME_FIELDS = ['mirror', 'mirrorFiles', 'lastSync', 'lastSyncFiles', 'syncError']
const timers = new Map()
const inflight = new Map()
const storeIds = new WeakMap()
let nextStoreId = 1

function storeKey(store) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) return '0'
  let id = storeIds.get(store)
  if (!id) {
    id = nextStoreId++
    storeIds.set(store, id)
  }
  return String(id)
}

function keyOf(store, projectId, taskId) {
  return storeKey(store) + '\0' + projectId + '\0' + taskId
}

function isValidSyncMinutes(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SYNC_MINUTES
}

function notify(win, id) {
  if (!win) return
  try {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return
    if (win.webContents && typeof win.webContents.send === 'function') win.webContents.send('update', id)
  } catch {}
}

function errorMessage(error) {
  const message = error && error.message ? String(error.message) : String(error || '')
  return message.trim() || '同步失败'
}

function loadMirror() {
  return require('./mirror.cjs')
}

function updateRuntime(store, projectId, taskId, patch, guard) {
  if (typeof store.updateTaskRuntime === 'function')
    return store.updateTaskRuntime(projectId, taskId, patch, guard)
  if (typeof store.get !== 'function' || typeof store.save !== 'function') return null
  const project = store.get(projectId)
  const task = (project.tasks || []).find((item) => item && item.id === taskId)
  if (!task || (typeof guard === 'function' && !guard(task))) return null
  let changed = false
  for (const field of RUNTIME_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue
    task[field] = patch[field]
    changed = true
  }
  if (!changed) return null
  return store.save(project)
}

async function executeSync(store, projectId, taskId, win, { mirrorRoot, expectedTask } = {}) {
  const project = store.get(projectId)
  const task = (project.tasks || []).find((item) => item && item.id === taskId)
  const snapshot = task ? { id: task.id, remote: task.remote, path: task.path, lastSync: task.lastSync } : null
  const guard = snapshot
    ? (latest) =>
        latest &&
        latest.id === taskId &&
        latest.remote === snapshot.remote &&
        latest.path === snapshot.path &&
        latest.lastSync === snapshot.lastSync
    : () => false
  try {
    if (!task) throw Error('找不到任务')
    if (!task.remote) throw Error('该任务未绑定远程目录')
    if (expectedTask && (task.remote !== expectedTask.remote || task.path !== expectedTask.path))
      throw Error('任务绑定已变化，请重新确认同步目标')
    const mirror = loadMirror()
    if (!mirror || typeof mirror.syncMirror !== 'function') throw Error('镜像同步模块不可用')
    const result = await mirror.syncMirror(store, projectId, task, { mirrorRoot })
    if (!result || typeof result !== 'object') throw Error('同步结果无效')
    const mirrorPath =
      typeof result.mirror === 'string' && result.mirror.trim() ? result.mirror : task.mirror || ''
    if (!mirrorPath) throw Error('镜像路径无效')
    const copied = Array.isArray(result.copied) ? result.copied : []
    const mirrorFiles = Array.isArray(result.mirrorFiles) ? result.mirrorFiles : []
    const updated = updateRuntime(
      store,
      projectId,
      taskId,
      {
        mirror: mirrorPath,
        mirrorFiles,
        lastSync: new Date().toISOString(),
        lastSyncFiles: copied.length,
        syncError: '',
      },
      guard,
    )
    if (updated) notify(win, projectId)
    if (!updated && expectedTask) throw Error('任务同步状态已更新，请重新检查')
    return { mirror: mirrorPath, copied, summary: result.summary }
  } catch (error) {
    const message = errorMessage(error)
    try {
      updateRuntime(store, projectId, taskId, { syncError: message }, guard)
    } catch {}
    notify(win, projectId)
    throw error
  }
}

function runSync(store, projectId, taskId, win, options) {
  const key = keyOf(store, projectId, taskId)
  const current = inflight.get(key)
  if (current) return current
  const promise = executeSync(store, projectId, taskId, win, options)
  inflight.set(key, promise)
  const clear = () => {
    if (inflight.get(key) === promise) inflight.delete(key)
  }
  promise.then(clear, clear)
  return promise
}

function clearProject(projectId) {
  for (const [key, entry] of [...timers]) {
    if (entry.projectId !== projectId) continue
    clearInterval(entry.timer)
    timers.delete(key)
  }
}

function reconcileSchedules(store, projectId, win) {
  let project
  try {
    project = store.get(projectId)
  } catch {
    clearProject(projectId)
    return
  }
  const desired = new Map()
  for (const task of project.tasks || []) {
    if (!task || typeof task.id !== 'string' || !task.remote) continue
    if (!isValidSyncMinutes(task.syncMinutes)) continue
    desired.set(task.id, task.syncMinutes)
  }
  for (const [key, entry] of [...timers]) {
    if (entry.projectId !== projectId) continue
    const minutes = desired.get(entry.taskId)
    if (entry.store !== store || minutes === undefined || minutes !== entry.minutes) {
      clearInterval(entry.timer)
      timers.delete(key)
    }
  }
  for (const [taskId, minutes] of desired) {
    const key = keyOf(store, projectId, taskId)
    const existing = timers.get(key)
    if (existing) {
      existing.win = win
      continue
    }
    const entry = { timer: null, store, projectId, taskId, minutes, win }
    entry.timer = setInterval(() => {
      const current = timers.get(key) || entry
      runSync(store, projectId, taskId, current.win).catch(() => {})
    }, minutes * 60 * 1000)
    timers.set(key, entry)
  }
}

function disposeSchedules() {
  for (const entry of timers.values()) clearInterval(entry.timer)
  timers.clear()
}

function syncTimerCount(projectId) {
  if (projectId == null) return timers.size
  let count = 0
  for (const entry of timers.values()) if (entry.projectId === projectId) count += 1
  return count
}

module.exports = {
  MAX_SYNC_MINUTES,
  isValidSyncMinutes,
  runSync,
  reconcileSchedules,
  scheduleSync: reconcileSchedules,
  clearProject,
  disposeSchedules,
  syncTimerCount,
}

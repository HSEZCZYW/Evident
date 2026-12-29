const { contextBridge, ipcRenderer } = require('electron')

const EXECUTION_ERROR_MARKER = '\n__EVIDENT_EXECUTION_ERROR__'

function parseExecutionError(error) {
  const message = String(error && typeof error === 'object' && error.message ? error.message : error || '')
  const index = message.lastIndexOf(EXECUTION_ERROR_MARKER)
  if (index < 0) return null
  try {
    const info = JSON.parse(message.slice(index + EXECUTION_ERROR_MARKER.length))
    if (!info || typeof info !== 'object') return null
    const parsed = new Error(String(info.message || '执行请求失败'))
    if (info.name) parsed.name = info.name
    for (const key of ['code', 'changes', 'details', 'export', 'runner', 'checklist']) {
      if (info[key] !== undefined) parsed[key] = info[key]
    }
    return parsed
  } catch {
    return null
  }
}

async function invokeExecution(data = {}) {
  try {
    return await ipcRenderer.invoke('execution', data)
  } catch (error) {
    const parsed = parseExecutionError(error)
    if (parsed) throw parsed
    throw error
  }
}

contextBridge.exposeInMainWorld('evident', {
  onOpenMausStopped: (fn) => {
    const listener = () => fn()
    ipcRenderer.on('openmaus-stopped', listener)
    return () => ipcRenderer.removeListener('openmaus-stopped', listener)
  },
  terminal: (fn) => {
    const listener = (_, event) => fn(event)
    ipcRenderer.on('terminal', listener)
    return () => ipcRenderer.removeListener('terminal', listener)
  },
  request: (action, data = {}) => action === 'execution'
    ? invokeExecution(data)
    : ipcRenderer.invoke('request', action, data),
  execution: (data = {}) => invokeExecution(data),
  subscribe: (fn) => {
    const listener = (_, id) => fn(id)
    ipcRenderer.on('update', listener)
    return () => ipcRenderer.removeListener('update', listener)
  },
  subscribeAgent: (fn) => {
    const listener = (_, event) => fn(event)
    ipcRenderer.on('agent', listener)
    return () => ipcRenderer.removeListener('agent', listener)
  },
  subscribeRoom: (fn) => {
    const listener = (_, id) => fn(id)
    ipcRenderer.on('model-room', listener)
    return () => ipcRenderer.removeListener('model-room', listener)
  },
  // --- usage-budget integration (compact merge block) ---
  usageBudget: (data = {}) => ipcRenderer.invoke('usage-budget', data),
  // --- end usage-budget integration ---
})

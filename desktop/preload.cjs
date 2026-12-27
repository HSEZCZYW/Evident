const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('evident', {
  terminal: (fn) => {
    const listener = (_, event) => fn(event)
    ipcRenderer.on('terminal', listener)
    return () => ipcRenderer.removeListener('terminal', listener)
  },
  request: (action, data = {}) => ipcRenderer.invoke('request', action, data),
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
})

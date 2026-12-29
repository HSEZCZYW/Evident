const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('meter', {
  snapshot: (thread) => ipcRenderer.invoke('meter:snapshot', thread),
  togglePin: () => ipcRenderer.invoke('meter:pin'),
  compact: (enabled) => ipcRenderer.invoke('meter:compact', enabled),
});

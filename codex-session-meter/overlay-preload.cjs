const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayMeter', {
  hover: (index) => ipcRenderer.send('meter-overlay:hover', index),
  onStats: (handler) => ipcRenderer.on('meter-overlay:stats', (_event, stats) => handler(stats)),
  onDetail: (handler) => ipcRenderer.on('meter-overlay:detail', (_event, value) => handler(value)),
});

// The studio pages get only `onairUpdate` (the update icon). Solo's own local pages
// (first start, starting) also get `solo`: choose folders, save, read the log.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('onairUpdate', {
  check: () => ipcRenderer.invoke('update', 'check'),
  install: () => ipcRenderer.invoke('update', 'install'),
  onStatus: (cb) => ipcRenderer.on('update-status', (e, status) => cb(status)),
});

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('solo', {
    config: () => ipcRenderer.invoke('solo', 'config'),
    chooseFolder: (kind) => ipcRenderer.invoke('solo', 'chooseFolder', kind),
    freeSpace: (dir) => ipcRenderer.invoke('solo', 'freeSpace', dir),
    save: (values) => ipcRenderer.invoke('solo', 'save', values),
    log: () => ipcRenderer.invoke('solo', 'log'),
    onLog: (cb) => ipcRenderer.on('solo-log', (e, line) => cb(line)),
    onError: (cb) => ipcRenderer.on('solo-error', (e, msg) => cb(msg)),
  });
}

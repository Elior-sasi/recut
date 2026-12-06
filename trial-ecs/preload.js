const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('trial', { info: () => ipcRenderer.invoke('info'), save: (b, r) => ipcRenderer.invoke('save', b, r) });

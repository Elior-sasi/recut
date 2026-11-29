// Recut - bridge between the page and the native engine
const { contextBridge, ipcRenderer } = require('electron');

let logCb = null, progCb = null;
ipcRenderer.on('ff:log', (_e, line) => { if (logCb) logCb(line); });
ipcRenderer.on('ff:progress', (_e, p) => { if (progCb) progCb(p); });

contextBridge.exposeInMainWorld('recut', {
  native: true,
  caps: () => ipcRenderer.invoke('ff:caps'),
  put: (name, chunk, append) => ipcRenderer.invoke('ff:put', name, chunk, append),
  size: name => ipcRenderer.invoke('ff:size', name),
  read: (name, off, len) => ipcRenderer.invoke('ff:read', name, off, len),
  del: name => ipcRenderer.invoke('ff:del', name),
  exec: args => ipcRenderer.invoke('ff:exec', args),
  onLog: cb => { logCb = cb; },
  onProgress: cb => { progCb = cb; },
  version: () => ipcRenderer.invoke('app:version'),
  onUpdateReady: cb => ipcRenderer.on('update-ready', (_e, v) => cb(v)),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openExternal: url => ipcRenderer.invoke('app:openExternal', url),
  // screen/window picker: cb(list) must resolve to {id, audio} or null
  onPickSource: cb => ipcRenderer.on('pick-source', async (_e, token, list) => {
    let c = null;
    try { c = await cb(list); } catch (_) {}
    ipcRenderer.send('pick-source-reply', token, c);
  })
});

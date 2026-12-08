const { contextBridge, ipcRenderer } = require('electron');

// Keep the renderer isolated: expose only the small set of file actions Finn needs.
contextBridge.exposeInMainWorld('finnDesktop', {
  chooseFolders: () => ipcRenderer.invoke('finn:choose-folders'),
  getRoots: () => ipcRenderer.invoke('finn:get-roots'),
  removeRoot: (rootPath) => ipcRenderer.invoke('finn:remove-root', rootPath),
  scan: () => ipcRenderer.invoke('finn:scan'),
  getStorageSpace: () => ipcRenderer.invoke('finn:get-storage-space'),
  moveFile: (details) => ipcRenderer.invoke('finn:move-file', details),
  hashFile: (filePath) => ipcRenderer.invoke('finn:hash-file', filePath),
  reveal: (filePath) => ipcRenderer.invoke('finn:reveal', filePath)
});

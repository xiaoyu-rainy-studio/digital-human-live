const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('digitalHumanDesktop', {
  saveViduKey: (key) => ipcRenderer.invoke('desktop:save-vidu-key', key),
})

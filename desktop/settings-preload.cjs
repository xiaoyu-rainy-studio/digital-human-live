const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktopSettings', {
  saveViduKey: key => ipcRenderer.invoke('desktop:save-vidu-key', key),
})

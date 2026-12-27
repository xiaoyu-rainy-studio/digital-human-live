const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, listener) {
  const callback = (_event, payload) => listener(payload)
  ipcRenderer.on(channel, callback)
  return () => ipcRenderer.removeListener(channel, callback)
}

contextBridge.exposeInMainWorld('digitalHumanDesktop', {
  invoke: (action, args) => ipcRenderer.invoke('desktop:invoke', action, args),
  openViduSettings: () => ipcRenderer.invoke('desktop:open-vidu-settings'),
  openSignal: (id, sessionId) => ipcRenderer.invoke('desktop:signal-open', id, sessionId),
  sendSignal: (id, payload) => ipcRenderer.send('desktop:signal-send', id, payload),
  closeSignal: (id) => ipcRenderer.send('desktop:signal-close', id),
  onSignal: (listener) => subscribe('desktop:signal-event', listener),
  onProviderChanged: (listener) => subscribe('desktop:provider-changed', listener),
})

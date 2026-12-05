const { app, BrowserWindow, dialog, ipcMain, safeStorage, session } = require('electron')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { DESKTOP_TOKEN_HEADER, startServer } = require('./dist-app/server.cjs')

const APP_ID = 'studio.rainy.digitalhumanlive'
const HOST = '127.0.0.1'

let mainWindow
let backend

async function readViduKey(file) {
  try {
    const encrypted = await fs.readFile(file)
    const { result } = await safeStorage.decryptStringAsync(encrypted)
    return result
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('无法读取已保存的 Vidu API Key')
    return undefined
  }
}

async function saveViduKey(file, key) {
  const encrypted = await safeStorage.encryptStringAsync(key)
  const tempFile = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(tempFile, encrypted, { flag: 'wx' })
    await fs.rename(tempFile, file)
  } finally {
    await fs.rm(tempFile, { force: true })
  }
}

function configureSession(desktopSession, origin, token) {
  const signalOrigin = origin.replace(/^http:/, 'ws:')
  const belongsToApp = (value) => URL.canParse(value) && new URL(value).origin === origin
  const allowsMedia = (contents, permission, url, isMainFrame) =>
    contents === mainWindow?.webContents && permission === 'media' && isMainFrame && belongsToApp(url)

  desktopSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    allowsMedia(contents, permission, requestingOrigin, details.isMainFrame))
  desktopSession.setPermissionRequestHandler((contents, permission, reply, details) => {
    reply(Boolean(allowsMedia(contents, permission, details.requestingUrl, details.isMainFrame)))
  })

  desktopSession.webRequest.onBeforeSendHeaders((details, reply) => {
    const target = new URL(details.url).origin
    if (target === origin || target === signalOrigin) {
      details.requestHeaders[DESKTOP_TOKEN_HEADER] = token
    }
    reply({ requestHeaders: details.requestHeaders })
  })

  const policy = [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' https://g.alicdn.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https: blob: data:",
    `connect-src 'self' ${signalOrigin} https: wss:`,
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')
  desktopSession.webRequest.onHeadersReceived((details, reply) => {
    if (details.resourceType === 'mainFrame' && belongsToApp(details.url)) {
      reply({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [policy] } })
      return
    }
    reply({})
  })
}

async function launch() {
  app.setAppUserModelId(APP_ID)
  const userData = app.getPath('userData')
  const keyFile = path.join(userData, 'vidu-key.bin')
  const token = randomUUID()
  const environment = {
    ...process.env,
    ACCESS_TOKEN: '',
    DATA_DIR: path.join(userData, 'data'),
    PUBLIC_BASE_URL: '',
    VIDU_API_KEY: await readViduKey(keyFile) ?? process.env.VIDU_API_KEY,
  }
  backend = await startServer({
    host: HOST,
    port: 0,
    webDist: path.join(process.resourcesPath, 'web'),
    environment,
    desktopToken: token,
  })

  const origin = `http://${HOST}:${backend.port}`
  const desktopSession = session.fromPartition('digital-human-live')
  configureSession(desktopSession, origin, token)

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 840,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      session: desktopSession,
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault())

  ipcMain.handle('desktop:save-vidu-key', async (event, value) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
        new URL(event.senderFrame.url).origin !== origin) {
      throw new Error('无法从当前页面保存密钥')
    }
    const key = typeof value === 'string' ? value.trim() : ''
    if (!key || key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) throw new Error('请输入有效的 Vidu API Key')
    if (environment.LIVE_PROVIDER?.trim().toLowerCase() === 'custom') throw new Error('当前使用自定义上游')
    try {
      await saveViduKey(keyFile, key)
      backend.setViduApiKey(key)
    } catch {
      throw new Error('Windows 无法加密保存 Vidu API Key')
    }
  })

  await mainWindow.loadURL(origin)
  mainWindow.show()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => backend?.close())
  app.whenReady().then(launch).catch((error) => {
    console.error('Desktop startup failed:', error)
    dialog.showErrorBox('Digital Human Live 启动失败', error.message)
    app.exit(1)
  })
}

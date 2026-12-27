const { app, BrowserWindow, dialog, ipcMain, Menu, protocol, safeStorage, session, shell } = require('electron')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { parseEnv } = require('node:util')

const APP_ID = 'studio.rainy.digitalhumanlive'
const APP_URL = 'dhl://app'
const SETTINGS_PAGE = '/settings.html'
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://g.alicdn.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "media-src 'self' https: data: blob:",
  "connect-src 'self' https: wss:",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

let mainWindow
let settingsWindow
let backend

protocol.registerSchemesAsPrivileged([{ scheme: 'dhl', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

function appPath(value) {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === 'dhl:' && url.host === 'app' && !url.username && !url.password ? url.pathname || '/' : null
}

function servesMainPage(value) {
  return ['/', '/index.html'].includes(appPath(value))
}

function isSender(event, window, matchesPath) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame && event.senderFrame === event.sender.mainFrame && matchesPath(event.senderFrame.url))
}

async function readFileIfPresent(file) {
  try {
    return await fs.readFile(file)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readViduKey(file) {
  try {
    const encrypted = await readFileIfPresent(file)
    if (encrypted) return (await safeStorage.decryptStringAsync(encrypted)).result
  } catch {
    console.warn('无法读取已保存的 Vidu API Key')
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

function configureSession(desktopSession) {
  const webRoot = path.join(process.resourcesPath, 'web')
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }
  desktopSession.protocol.handle('dhl', async request => {
    const route = appPath(request.url)
    if (request.method !== 'GET') return new Response(null, { status: 405 })
    let file
    if (route === '/' || route === '/index.html') file = path.join(webRoot, 'index.html')
    else if (route === SETTINGS_PAGE || route === '/settings.js') file = path.join(__dirname, route.slice(1))
    else if (/^\/assets\/[\w.-]+\.(css|js)$/.test(route ?? '')) file = path.join(webRoot, route.slice(1))
    else return new Response(null, { status: 404 })
    const content = await readFileIfPresent(file)
    if (!content) return new Response(null, { status: 404 })
    return new Response(content, {
      headers: { 'Content-Type': mime[path.extname(file)], 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' },
    })
  })

  const allowsMedia = (contents, permission, isMainFrame) => Boolean(
    contents && contents === mainWindow?.webContents && permission === 'media' && isMainFrame && servesMainPage(contents.getURL()),
  )
  desktopSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    Boolean(appPath(requestingOrigin) && allowsMedia(contents, permission, details.isMainFrame)))
  desktopSession.setPermissionRequestHandler((contents, permission, reply, details) => {
    reply(servesMainPage(details.requestingUrl) && allowsMedia(contents, permission, details.isMainFrame))
  })
}

function createWindow(desktopSession, preload, options) {
  const window = new BrowserWindow({
    ...options,
    show: false,
    webPreferences: {
      session: desktopSession,
      preload: path.join(__dirname, preload),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('will-redirect', (event) => event.preventDefault())
  return window
}

async function launch() {
  app.setAppUserModelId(APP_ID)
  const userData = app.getPath('userData')
  await fs.mkdir(userData, { recursive: true })
  const keyFile = path.join(userData, 'vidu-key.bin')
  const configFile = path.join(userData, '.env')
  const savedConfig = await readFileIfPresent(configFile)
  const environment = { ...parseEnv(savedConfig?.toString() ?? ''), ...process.env }
  environment.DATA_DIR = path.join(userData, 'data')
  environment.VIDU_API_KEY = await readViduKey(keyFile) ?? environment.VIDU_API_KEY
  const usesCustomProvider = environment.LIVE_PROVIDER?.trim().toLowerCase() === 'custom'
  const { DatabaseSync } = require('node:sqlite')
  backend = require('./dist-app/server.cjs').createDesktopBackend(environment, file => new DatabaseSync(file))

  // 跨重启保留本机转写和待补存记录，关闭此分区的 HTTP 缓存。
  const desktopSession = session.fromPartition('persist:digital-human-live', { cache: false })
  configureSession(desktopSession)
  mainWindow = createWindow(desktopSession, 'preload.cjs', { width: 1280, height: 850, minWidth: 840, minHeight: 620 })
  // 仅当还有转写只存在内存中时，主页面会请求阻止关闭。
  mainWindow.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      message: '还有转写没有保存',
      detail: '当前无法写入本机存储，离开会丢失未保存的内容。请返回页面重试。',
      buttons: ['返回页面', '仍要离开'],
      defaultId: 0,
      cancelId: 0,
    })
    if (choice === 1) event.preventDefault()
  })

  function validateMain(event) {
    if (!isSender(event, mainWindow, servesMainPage)) throw new Error('桌面操作来源无效')
  }

  ipcMain.handle('desktop:invoke', (event, action, args) => {
    validateMain(event)
    return backend.invoke(action, args)
  })
  ipcMain.handle('desktop:open-vidu-settings', event => {
    validateMain(event)
    return openSettings()
  })
  ipcMain.handle('desktop:signal-open', (event, id, sessionId) => {
    validateMain(event)
    backend.openSignal(id, sessionId, payload => {
      if (!event.sender.isDestroyed()) event.sender.send('desktop:signal-event', payload)
    })
  })
  ipcMain.on('desktop:signal-send', (event, id, payload) => {
    if (isSender(event, mainWindow, servesMainPage)) backend.sendSignal(id, payload)
  })
  ipcMain.on('desktop:signal-close', (event, id) => {
    if (isSender(event, mainWindow, servesMainPage)) backend.closeSignal(id)
  })
  ipcMain.handle('desktop:save-vidu-key', async (event, value) => {
    if (!isSender(event, settingsWindow, url => appPath(url) === SETTINGS_PAGE) || usesCustomProvider) {
      throw new Error('无法从当前页面保存 Vidu API Key')
    }
    const key = typeof value === 'string' ? value.trim() : ''
    if (!key || key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) throw new Error('请输入有效的 Vidu API Key')
    try {
      await saveViduKey(keyFile, key)
    } catch {
      throw new Error('Windows 无法加密保存 Vidu API Key')
    }
    backend.setViduApiKey(key)
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:provider-changed')
  })

  async function openSettings() {
    if (usesCustomProvider) throw new Error('使用自定义上游时无法设置 Vidu API Key')
    if (settingsWindow && !settingsWindow.isDestroyed()) return settingsWindow.focus()
    const window = createWindow(desktopSession, 'settings-preload.cjs', {
      width: 470, height: 250, useContentSize: true, parent: mainWindow, modal: true, resizable: false, autoHideMenuBar: true,
    })
    settingsWindow = window
    window.removeMenu()
    window.on('closed', () => { if (settingsWindow === window) settingsWindow = undefined })
    try {
      await window.loadURL(`${APP_URL}${SETTINGS_PAGE}`)
      if (!window.isDestroyed()) window.show()
    } catch {
      if (!window.isDestroyed()) window.destroy()
      throw new Error('无法打开 Vidu API Key 设置，请重新启动应用后再试')
    }
  }

  const handleMenuError = error => dialog.showErrorBox('Digital Human Live', error.message)
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '设置', submenu: [
      { id: 'settings-vidu', label: 'Vidu API Key…', enabled: !usesCustomProvider, click: () => { void openSettings().catch(handleMenuError) } },
      { label: '打开桌面配置所在文件夹', click: () => {
        void fs.writeFile(configFile, '# Digital Human Live desktop configuration\n', { flag: 'wx' })
          .catch(error => { if (error.code !== 'EEXIST') throw error })
          .then(() => shell.showItemInFolder(configFile)).catch(handleMenuError)
      } },
      { type: 'separator' },
      { role: 'quit', label: '退出' },
    ] },
  ]))

  await mainWindow.loadURL(`${APP_URL}/`)
  function disconnectRenderer() {
    try {
      backend.disconnectRenderer()
    } finally {
      desktopSession.flushStorageData()
    }
  }
  // 首次载入后只监听主窗口。did-navigate 不包含同一文档内的跳转。
  mainWindow.webContents.on('did-navigate', disconnectRenderer)
  mainWindow.webContents.on('render-process-gone', disconnectRenderer)
  mainWindow.once('closed', disconnectRenderer)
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

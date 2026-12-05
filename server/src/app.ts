import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import http, { type IncomingMessage } from 'node:http'
import { WebSocketServer } from 'ws'
import { loadConfig } from './config'
import { getDb } from './db'
import { requestUser, requireAuth } from './auth'
import { LiveService } from './live-service'
import { ContactService } from './contact-service'
import { SignalTicketStore } from './ticket-store'
import { SignalBridge } from './signal-bridge'
import { SessionCleanup } from './cleanup'
import { buildRoutes } from './routes'

interface ServerOptions {
  host: string
  port?: number
  webDist: string
  environment?: NodeJS.ProcessEnv
  desktopToken?: string
}

export const DESKTOP_TOKEN_HEADER = 'x-dhl-desktop-token'

export async function startServer(options: ServerOptions) {
  const config = loadConfig(options.environment)
  const db = getDb()

  const tickets = new SignalTicketStore(db)
  const liveService = new LiveService(db, tickets)
  const contactService = new ContactService(db)
  const signalServer = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
  const bridge = new SignalBridge(signalServer, liveService)
  const canAccess = (request: IncomingMessage) => !options.desktopToken || request.headers[DESKTOP_TOKEN_HEADER] === options.desktopToken

  const app = express()
  app.disable('x-powered-by')
  if (options.desktopToken) {
    app.use((req, res, next) => {
      if (canAccess(req)) return next()
      res.sendStatus(403)
    })
  }
  app.use(express.json({ limit: '4mb' }))

  // 上传目录必须公网可读（音色克隆参考音频要被上游拉取），因此不做口令校验
  app.use('/uploads', express.static(config.uploadsDir, { fallthrough: false, maxAge: '1h' }))

  const router = buildRoutes(liveService, contactService, bridge)
  app.use((req, _res, next) => {
    ;(req as any).userId = requestUser(req)
    next()
  })
  app.use('/api', (req: any, res, next) => {
    if (req.path === '/health' || req.path === '/bootstrap') return next()
    return requireAuth(req, res, next)
  })
  app.use(router)

  // 生产模式：托管 web/dist 单页应用
  const webDist = options.webDist
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist, { maxAge: '1h', index: false }))
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next()
      res.sendFile(path.join(webDist, 'index.html'))
    })
  }

  const server = http.createServer(app)
  server.on('upgrade', (request, socket, head) => {
    if (canAccess(request) && SignalBridge.matchesPath(request.url)) {
      bridge.handleUpgrade(request, socket, head)
    } else {
      socket.destroy()
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? config.port, options.host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法读取 HTTP 服务地址')

  const cleanup = new SessionCleanup(db, liveService)
  cleanup.start()

  return {
    port: address.port,
    setViduApiKey(key: string) {
      if (config.upstream.name === 'vidu') config.upstream.apiKey = key
    },
    close() {
      cleanup.stop()
      server.close()
      server.closeAllConnections()
      for (const client of signalServer.clients) client.terminate()
      signalServer.close()
    },
  }
}

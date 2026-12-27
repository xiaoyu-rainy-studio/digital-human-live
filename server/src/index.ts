import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import http from 'node:http'
import Database from 'better-sqlite3'
import { WebSocketServer } from 'ws'
import { loadConfig } from './config'
import { openDatabase } from './db'
import { requestUser, requireAuth } from './auth'
import { LiveService } from './live-service'
import { ContactService } from './contact-service'
import { SignalTicketStore } from './ticket-store'
import { SignalBridge } from './signal-bridge'
import { SessionCleanup } from './cleanup'
import { buildRoutes } from './routes'

const here = path.dirname(fileURLToPath(import.meta.url))

function main() {
  const config = loadConfig()
  const db = openDatabase(file => new Database(file))

  const tickets = new SignalTicketStore(db)
  const liveService = new LiveService(db, tickets)
  const contactService = new ContactService(db, (userId, contactId) => liveService.isStartingCall(userId, contactId))
  const bridge = new SignalBridge(new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 }), liveService, contactService)

  const app = express()
  app.disable('x-powered-by')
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
  const webDist = path.resolve(here, '../../web/dist')
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist, { maxAge: '1h', index: false }))
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next()
      res.sendFile(path.join(webDist, 'index.html'))
    })
  }

  const server = http.createServer(app)
  server.on('upgrade', (request, socket, head) => {
    if (SignalBridge.matchesPath(request.url)) {
      bridge.handleUpgrade(request, socket, head)
    } else {
      socket.destroy()
    }
  })

  const cleanup = new SessionCleanup(db, liveService)
  cleanup.start()

  server.listen(config.port, process.env.HOST?.trim() || '127.0.0.1', () => {
    const chatReady = config.chat.baseUrl && config.chat.apiKey
    console.log('')
    console.log('  实时数字人对话 · digital-human-live')
    console.log(`  ├─ 服务地址     http://localhost:${config.port}`)
    console.log(`  ├─ 上游 Provider ${config.upstream.name === 'vidu' ? 'Vidu S1 Live API' : '自定义'}（${config.upstream.baseUrl || '未配置 baseUrl'}）`)
    console.log(`  ├─ 上游密钥     ${config.upstream.apiKey ? '已配置' : '⚠️ 未配置（创建通话会失败）'}`)
    console.log(`  ├─ 访问口令     ${config.accessToken ? '已开启（Bearer ACCESS_TOKEN）' : '未开启（完全开放）'}`)
    console.log(`  ├─ 音色克隆     ${config.publicBaseUrl ? `已开启（${config.publicBaseUrl}）` : '未开启（需配置 PUBLIC_BASE_URL）'}`)
    console.log(`  ├─ 文字聊天     ${chatReady ? `已开启（${config.chat.baseUrl}）` : '未开启（需配置 OPENAI_* ）'}`)
    console.log(`  └─ 数据目录     ${config.dataDir}`)
    console.log('')
  })
}

main()

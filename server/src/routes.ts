import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Router, raw } from 'express'
import { getBootstrap, loadConfig } from './config'
import { ContactNotFound, ContactService } from './contact-service'
import { LiveService, SessionNotFound, ValidationError } from './live-service'
import type { SignalBridge } from './signal-bridge'

const AUDIO_EXTENSIONS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/opus': 'opus',
  'application/octet-stream': 'wav',
}

export function buildRoutes(liveService: LiveService, contactService: ContactService, bridge: SignalBridge) {
  const router = Router()

  // ---- 公开接口（不需要访问口令）----
  router.get('/api/health', (_req, res) => {
    res.json({ success: true, data: { status: 'ok', time: new Date().toISOString() } })
  })

  router.get('/api/bootstrap', (_req, res) => {
    res.json({ success: true, data: getBootstrap() })
  })

  // ---- 音色克隆参考音频上传（Vidu 要求公网可拉取的 URL）----
  router.post('/api/upload/audio', raw({ limit: '30mb', type: () => true }), (req, res) => {
    const config = loadConfig()
    if (!config.publicBaseUrl) {
      res.status(400).json({
        success: false,
        message: '音色克隆需要配置 PUBLIC_BASE_URL（本服务的公网地址），否则上游无法拉取参考音频',
      })
      return
    }
    const buffer: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '')
    if (!buffer.length) {
      res.status(400).json({ success: false, message: '音频内容为空' })
      return
    }
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    let ext = AUDIO_EXTENSIONS[contentType] || ''
    const queryExt = String(req.query.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    if (['wav', 'mp3', 'm4a', 'aac', 'ogg', 'flac', 'opus'].includes(queryExt)) ext = queryExt
    if (!ext) ext = 'wav'
    const name = `${crypto.randomUUID()}.${ext}`
    fs.writeFileSync(path.join(config.uploadsDir, name), buffer)
    res.json({ success: true, data: { url: `${config.publicBaseUrl}/uploads/${name}` } })
  })

  // ---- 实时通话 ----
  router.post('/api/live/sessions', wrap(async (req) => {
    const created = await bridge.createSession(req.userId, req.body || {})
    if (req.socket.destroyed) {
      // 创建期间关闭页面，客户端已经无法收到会话 ID。
      await bridge.hangup(req.userId, created.sessionId, 'client_disconnected')
    }
    return created
  }))

  router.get('/api/live/voices', wrap(async (req) => {
    return await liveService.listVoices(req.userId)
  }))

  router.post('/api/live/voices/clone', wrap(async (req) => {
    return await liveService.cloneVoice(req.userId, req.body || {})
  }))

  router.post('/api/live/sessions/:sessionId/signal-ticket', wrap(async (req) => {
    return await liveService.createSignalTicket(req.userId, req.params.sessionId)
  }))

  router.get('/api/live/sessions/:sessionId', wrap(async (req) => {
    const sync = req.query.sync === 'true' || req.query.sync === '1'
    return await liveService.getSession(req.userId, req.params.sessionId, sync)
  }))

  router.get('/api/live/sessions', wrap(async (req) => {
    const limit = Number.parseInt(String(req.query.limit || '20'), 10) || 20
    return liveService.listSessions(req.userId, limit, req.query.summary === '1', beforeId(req.query.before))
  }))

  router.post('/api/live/sessions/:sessionId/hangup', wrap(async (req) => {
    const reason = req.body?.reason ? String(req.body.reason) : 'user_end'
    return bridge.hangup(req.userId, req.params.sessionId, reason, req.body?.retry === true)
  }))

  router.post('/api/live/sessions/:sessionId/heartbeat', wrap(async (req) => {
    const networkType = req.body?.networkType ? String(req.body.networkType) : ''
    return await liveService.heartbeat(req.userId, req.params.sessionId, networkType)
  }))

  // ---- 联系人 ----
  router.get('/api/live/contacts', wrap(async (req) => contactService.listContacts(req.userId)))
  router.post('/api/live/contacts', wrap(async (req) => contactService.createContact(req.userId, req.body || {})))
  router.get('/api/live/contacts/:contactId', wrap(async (req) => contactService.requireContact(req.userId, req.params.contactId)))
  router.put('/api/live/contacts/:contactId', wrap(async (req) => contactService.updateContact(req.userId, req.params.contactId, req.body || {})))
  router.delete('/api/live/contacts/:contactId', wrap(async (req) => contactService.deleteContact(req.userId, req.params.contactId)))
  router.get('/api/live/contacts/:contactId/messages', wrap(async (req) => {
    const limit = Number.parseInt(String(req.query.limit || '60'), 10) || 60
    const sessionId = req.query.sessionId
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128)) {
      throw new ValidationError('无效的会话 ID')
    }
    return contactService.listMessages(req.userId, req.params.contactId, limit, beforeId(req.query.before), sessionId)
  }))
  router.post('/api/live/contacts/:contactId/messages', wrap(async (req) => {
    return await contactService.sendMessage(req.userId, req.params.contactId, req.body || {})
  }))
  router.post('/api/live/contacts/:contactId/call-history', wrap(async (req) => {
    return await Promise.resolve(contactService.appendCallHistory(req.userId, req.params.contactId, req.body || {}))
  }))

  return router
}

function beforeId(value: unknown) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.length > 128) throw new ValidationError('无效的分页位置')
  return value
}

/** 统一响应包装：{success, data|message}，ValidationError→400、找不到→404、上游异常→502 */
function wrap(handler: (req: any) => Promise<unknown>) {
  return async (req: any, res: any) => {
    try {
      const data = await handler(req)
      res.json({ success: true, data })
    } catch (error) {
      if (error instanceof ValidationError) {
        const status = error instanceof ContactNotFound || error instanceof SessionNotFound ? 404 : 400
        res.status(status).json({ success: false, message: error.message })
        return
      }
      const status = (error as any)?.status && Number.isFinite((error as any).status) ? Number((error as any).status) : 502
      const message = error instanceof Error && error.message ? error.message : '请求失败'
      console.warn(`[api] ${req.method} ${req.originalUrl} 失败: ${message}`)
      res.status(status).json({ success: false, message })
    }
  }
}

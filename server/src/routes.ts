import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Router, json, raw } from 'express'
import { loadConfig } from './config'
import { ContactService } from './contact-service'
import { LiveService, ValidationError } from './live-service'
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
    const config = loadConfig()
    res.json({
      success: true,
      data: {
        authRequired: Boolean(config.accessToken),
        provider: config.upstream.name,
        providerLabel: config.upstream.name === 'vidu' ? 'Vidu S1 Live API' : '自定义上游',
        providerConfigured: Boolean(config.upstream.apiKey && config.upstream.baseUrl),
        cloneEnabled: Boolean(config.publicBaseUrl),
        chatEnabled: Boolean(config.chat.baseUrl && config.chat.apiKey),
      },
    })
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
    return await liveService.createSession(req.userId, req.body || {})
  }, error => {
    if (isVoiceNotValid(error)) return '所选音色尚未激活或已失效，请重新选择音色后重试'
    return null
  }))

  router.get('/api/live/voices', wrap(async (req) => {
    return await liveService.listVoices(req.userId)
  }))

  router.post('/api/live/voices/clone', wrap(async (req) => {
    return await liveService.cloneVoice(req.userId, req.body || {})
  }, error => {
    const raw = error instanceof Error ? error.message : ''
    if (/返回 500/i.test(raw) && /internal server error/i.test(raw)) {
      const match = raw.match(/"trace_id"\s*:\s*"([^"]+)"/)
      return `音色克隆服务内部异常。请改用 16-bit WAV 或 MP3 后重试；如持续失败，请核对上游账号音色克隆权限。追踪号：${match ? match[1] : '未返回'}`
    }
    return null
  }))

  router.post('/api/live/sessions/:sessionId/signal-ticket', wrap(async (req) => {
    return await liveService.createSignalTicket(req.userId, req.params.sessionId)
  }, () => 'Live 会话不存在或无权访问', 404))

  router.get('/api/live/sessions/:sessionId', wrap(async (req) => {
    const sync = req.query.sync === 'true' || req.query.sync === '1'
    return await liveService.getSession(req.userId, req.params.sessionId, sync)
  }, () => 'Live 会话不存在或无权访问', 404))

  router.get('/api/live/sessions', wrap(async (req) => {
    const limit = Number.parseInt(String(req.query.limit || '20'), 10) || 20
    return await liveService.listSessions(req.userId, limit)
  }))

  router.post('/api/live/sessions/:sessionId/hangup', wrap(async (req) => {
    const reason = req.body?.reason ? String(req.body.reason) : 'user_end'
    bridge.sendHangup(req.params.sessionId, reason)
    return await liveService.hangup(req.userId, req.params.sessionId, reason)
  }, () => 'Live 会话不存在或无权访问', 404))

  router.post('/api/live/sessions/:sessionId/heartbeat', wrap(async (req) => {
    const networkType = req.body?.networkType ? String(req.body.networkType) : ''
    return await liveService.heartbeat(req.userId, req.params.sessionId, networkType)
  }, () => 'Live 会话不存在或无权访问', 404))

  // ---- 联系人 ----
  router.get('/api/live/contacts', wrap(async (req) => contactService.listContacts(req.userId)))
  router.post('/api/live/contacts', wrap(async (req) => contactService.createContact(req.userId, req.body || {})))
  router.get('/api/live/contacts/:contactId', wrap(async (req) => contactService.requireContact(req.userId, req.params.contactId), () => '角色不存在或无权访问', 404))
  router.put('/api/live/contacts/:contactId', wrap(async (req) => contactService.updateContact(req.userId, req.params.contactId, req.body || {}), () => '角色不存在或无权访问', 404))
  router.delete('/api/live/contacts/:contactId', wrap(async (req) => contactService.deleteContact(req.userId, req.params.contactId), () => '角色不存在或无权访问', 404))
  router.get('/api/live/contacts/:contactId/messages', wrap(async (req) => {
    const limit = Number.parseInt(String(req.query.limit || '60'), 10) || 60
    return await Promise.resolve(contactService.listMessages(req.userId, req.params.contactId, limit))
  }, () => '角色不存在或无权访问', 404))
  router.post('/api/live/contacts/:contactId/messages', wrap(async (req) => {
    return await contactService.sendMessage(req.userId, req.params.contactId, req.body || {})
  }))
  router.post('/api/live/contacts/:contactId/call-history', wrap(async (req) => {
    return await Promise.resolve(contactService.appendCallHistory(req.userId, req.params.contactId, req.body || {}))
  }))

  return router
}

/** 统一响应包装：{success, data|message}，ValidationError→400、找不到→404、上游异常→502 */
function wrap(
  handler: (req: any) => Promise<unknown>,
  mapError?: (error: unknown) => string | null,
  notFoundStatus = 400,
) {
  return async (req: any, res: any) => {
    try {
      const data = await handler(req)
      res.json({ success: true, data })
    } catch (error) {
      if (error instanceof ValidationError) {
        const message = (mapError && mapError(error)) || error.message
        res.status(notFoundStatus).json({ success: false, message })
        return
      }
      const status = (error as any)?.status && Number.isFinite((error as any).status) ? Number((error as any).status) : 502
      const message = error instanceof Error && error.message ? error.message : '请求失败'
      console.warn(`[api] ${req.method} ${req.originalUrl} 失败: ${message}`)
      res.status(status).json({ success: false, message })
    }
  }
}

function isVoiceNotValid(error: unknown) {
  const raw = error instanceof Error ? error.message.toLowerCase() : ''
  return raw.includes('voice is not valid') || raw.includes('"fields":"voice"')
}

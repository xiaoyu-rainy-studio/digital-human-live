import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './config'
import type { DB } from './db'
import { SignalTicketStore } from './ticket-store'
import { UPSTREAM_TIMEOUT, currentUpstream, upstreamJson, UpstreamError } from './upstream'

/** 业务校验失败 → HTTP 400 */
export class ValidationError extends Error {}

const MAX_KNOWLEDGE_TEXT_CHARS = 12_000
const MAX_PERSONA_CHARS = 50_000
const MAX_GREETING_CHARS = 2_000
const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
const ACTIVE_SESSION_WINDOW_MS = 90_000

const OFFICIAL_VOICES = [
  officialVoice('Tina', '甜甜 Tina', '温暖甜美，表达自然，适合日常陪伴与客服场景'),
  officialVoice('Cindy', '林欣宜 Cindy', '台湾口音，语气轻柔亲切'),
  officialVoice('Liora Mira', '清欢 Liora Mira', '温柔自然，适合陪伴与叙述场景'),
  officialVoice('Sunnybobi', '知芝 Sunnybobi', '活泼自然的邻家女孩声线'),
  officialVoice('Raymond', '林川野 Raymond', '清亮自然的年轻男声'),
  officialVoice('Ethan', '晨煦 Ethan', '标准普通话，阳光温暖、有活力'),
]

export interface SessionRecord {
  sessionId: string
  userId: string
  liveId: string
  callMode: string
  status: string
}

interface SessionRow {
  id: string
  user_id: string
  live_id: string | null
  call_mode: string
  persona: string
  avatar_uri: string
  voice: string | null
  knowledge_title: string | null
  knowledge_uri: string | null
  knowledge_text: string | null
  status: string
  rtc_json: string
  live_json: string
  billed_seconds: number
  credits_cost: number | null
  contact_id: string | null
  trace_id: string | null
  hangup_reason: string | null
  error_message: string | null
  created_at: number
  started_at: number | null
  ended_at: number | null
}

function officialVoice(id: string, name: string, description: string) {
  return { id, name, language: '多语种', description, source: 'official', state: 'active' }
}

export class LiveService {
  constructor(
    private db: DB,
    private tickets: SignalTicketStore,
  ) {}

  // ---------- 会话 ----------

  async createSession(userId: string, body: Record<string, any>) {
    const callMode = normalizeCallMode(text(body.callMode, body.call_mode))
    const contactId = uuidOrNull(firstText(text(body.contactId), text(body.contact_id)))
    const networkType = trimToLength(firstText(text(body.networkType), text(body.network_type)), 32)
    const persona = firstText(text(body.persona), text(body.avatarPersona))
    let imageUri = firstText(text(body.imageUri), text(body.image_uri), text(body.avatarUri))
    const knowledgeTitle = firstText(text(body.knowledgeTitle), text(body.knowledge_title))
    const knowledgeUri = firstText(text(body.knowledgeUri), text(body.knowledge_uri))
    const knowledgeText = firstText(text(body.knowledgeText), text(body.knowledge_text))
    const voice = normalizeVoice(text(body.voice))

    if (!hasText(persona)) throw new ValidationError('请填写数字人人设')
    if (!hasText(imageUri)) throw new ValidationError('请提供数字人头像图片地址')
    this.assertVoiceUsableForLive(userId, voice)
    this.assertNoActiveSession(userId)
    imageUri = await normalizeImageUriForUpstream(imageUri)

    const knowledgePrompt = buildKnowledgePrompt(knowledgeTitle, knowledgeUri, knowledgeText)
    const greetingInstruction = composeGreetingInstruction(
      firstText(text(body.greetingInstruction), text(body.greeting_instruction)),
      knowledgePrompt,
    )
    const personaPrompt = composePersonaPrompt(persona, knowledgePrompt)

    const avatar: Record<string, unknown> = {
      persona: personaPrompt,
      image_uri: imageUri.trim(),
    }
    if (hasText(voice)) avatar.voice = voice.trim()
    if (hasText(greetingInstruction)) avatar.greeting_instruction = greetingInstruction

    const payload: Record<string, unknown> = {
      call_mode: callMode,
      avatar,
    }
    if (body.enableTranscription === true || body.enable_transcription === true) {
      payload.audio = { enable_transcription: true }
    }
    putIfPresent(payload, 'moderation', body.moderation)
    putIfPresent(payload, 'extra_motion', body.extraMotion != null ? body.extraMotion : body.extra_motion)
    putIfPresent(payload, 'vad', body.vad)
    putIfPresent(payload, 'llm', body.llm)
    const idleTimeoutSeconds = intValue(body.idleTimeoutSeconds != null ? body.idleTimeoutSeconds : body.idle_timeout_seconds, DEFAULT_IDLE_TIMEOUT_SECONDS)
    payload.idle_timeout_seconds = Math.max(10, Math.min(7200, idleTimeoutSeconds))

    const cfg = currentUpstream()
    const upstream = await upstreamJson<any>(cfg, '/live/v1/lives', {
      method: 'POST',
      body: payload,
      timeoutMs: callMode === 'video' ? UPSTREAM_TIMEOUT.createVideo : UPSTREAM_TIMEOUT.createAudio,
    })
    const live = upstream?.live || {}
    const rtc = upstream?.rtc || {}
    const liveId = String(live.id || '')
    if (!hasText(liveId)) throw new Error('上游创建 Live 成功但未返回 live.id')

    const sessionId = crypto.randomUUID()
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO live_sessions (
           id, user_id, live_id, call_mode, persona, avatar_uri, voice,
           knowledge_title, knowledge_uri, knowledge_text, status,
           rtc_json, live_json, contact_id, client_last_seen_at, client_network_type,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        userId,
        liveId,
        callMode,
        personaPrompt,
        imageUri.trim(),
        voice,
        knowledgeTitle,
        knowledgeUri,
        hasText(knowledgeText) ? trimToLength(knowledgeText, MAX_KNOWLEDGE_TEXT_CHARS) : null,
        firstText(text(live.status), 'created'),
        JSON.stringify(rtc || {}),
        JSON.stringify(upstream || {}),
        contactId,
        now,
        hasText(networkType) ? networkType : null,
        now,
        now,
      )
    if (hasText(voice)) {
      this.db
        .prepare(
          `UPDATE custom_voices SET last_used_at = ?, updated_at = ?
           WHERE voice_id = ? AND user_id = ? AND usage_scope = 'live'`,
        )
        .run(now, now, voice, userId)
    }
    if (hasText(knowledgePrompt)) {
      this.recordEvent(sessionId, userId, 'local', 'knowledge_context', {
        title: hasText(knowledgeTitle) ? knowledgeTitle : '',
        uri: hasText(knowledgeUri) ? knowledgeUri : '',
        textLength: (knowledgeText || '').length,
        personaLength: personaPrompt.length,
      })
    }
    this.recordEvent(sessionId, userId, 'upstream', 'create_live', upstream)
    return this.sessionView(sessionId, userId, upstream)
  }

  async listVoices(userId: string) {
    const cfg = currentUpstream()
    let catalog: any[] = []
    let customVoiceSyncSucceeded = true
    try {
      const upstream = await upstreamJson<any>(cfg, '/live/v1/voices', { timeoutMs: UPSTREAM_TIMEOUT.query })
      catalog = normalizeVoiceList(upstream)
    } catch (error) {
      customVoiceSyncSucceeded = false
      console.info(`[live] 上游音色目录不可用，仅返回官方+自定义音色: ${(error as Error).message}`)
    }
    const stored = this.db
      .prepare(
        `SELECT voice_id, display_name, demo_audio_url, state, clone_error, created_at, last_used_at
         FROM custom_voices WHERE user_id = ? AND usage_scope = 'live'
         ORDER BY updated_at DESC`,
      )
      .all(userId) as any[]
    return {
      voices: mergeStoredCustomVoices(catalog, stored),
      defaultVoiceId: 'Tina',
      defaultVoiceName: 'Tina',
      source: cfg.name,
      customVoiceSyncSucceeded,
    }
  }

  async cloneVoice(userId: string, body: Record<string, any>) {
    const audioUrl = resolveVoiceCloneAudioUrl(
      firstText(text(body.audioUrl), text(body.audio_url)),
      loadConfig().publicBaseUrl,
    )
    const voiceId = normalizeVoiceCloneName(
      firstText(text(body.voiceId), text(body.voice_id), text(body.voice), text(body.voiceName)),
    )
    const referenceText = trimToLength(
      firstText(text(body.text), text(body.referenceText), text(body.reference_text)),
      4096,
    )
    if (!hasText(voiceId)) throw new ValidationError('声音 ID 不能为空')
    if (!/^[A-Za-z0-9_]{1,64}$/.test(voiceId)) {
      throw new ValidationError('声音 ID 需为 1 到 64 位，仅允许英文字母、数字和下划线')
    }
    const payload: Record<string, unknown> = {
      audio_url: audioUrl,
      voice: voiceId,
      language: 'zh',
    }
    if (hasText(referenceText)) payload.text = referenceText

    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO custom_voices (voice_id, user_id, display_name, source_audio_url, preview_text, usage_scope, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'live', 'processing', ?, ?)
         ON CONFLICT(voice_id) DO UPDATE SET
           source_audio_url = excluded.source_audio_url,
           preview_text = excluded.preview_text,
           state = 'processing', clone_error = NULL, updated_at = excluded.updated_at
         WHERE custom_voices.user_id = excluded.user_id`,
      )
      .run(voiceId, userId, voiceId, audioUrl, referenceText, now, now)

    const cfg = currentUpstream()
    let upstream: any
    try {
      upstream = await upstreamJson<any>(cfg, '/live/v1/voices/clone', {
        method: 'POST',
        body: payload,
        timeoutMs: UPSTREAM_TIMEOUT.cloneVoice,
      })
    } catch (error) {
      this.db
        .prepare(`UPDATE custom_voices SET state = 'failed', clone_error = ?, updated_at = ? WHERE voice_id = ? AND user_id = ?`)
        .run(trimToLength((error as Error).message, 2000), Date.now(), voiceId, userId)
      throw error
    }
    const demoAudio = firstText(
      text(upstream?.demo_audio),
      text(upstream?.demoAudio),
      text(upstream?.voice?.demo_audio),
    )
    this.db
      .prepare(
        `INSERT INTO custom_voices (voice_id, user_id, display_name, source_audio_url, demo_audio_url, preview_text, usage_scope, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'live', 'active', ?, ?)
         ON CONFLICT(voice_id) DO UPDATE SET
           display_name = excluded.display_name,
           source_audio_url = excluded.source_audio_url,
           demo_audio_url = COALESCE(excluded.demo_audio_url, custom_voices.demo_audio_url),
           preview_text = excluded.preview_text,
           usage_scope = 'live',
           state = 'active',
           clone_error = NULL,
           updated_at = excluded.updated_at
         WHERE custom_voices.user_id = excluded.user_id`,
      )
      .run(voiceId, userId, voiceId, audioUrl, hasText(demoAudio) ? demoAudio : null, referenceText, Date.now(), Date.now())
    return {
      ...(upstream || {}),
      activationState: 'active',
      voice: voiceId,
      voiceId,
      audioUrl,
      text: referenceText,
    }
  }

  createSignalTicket(userId: string, sessionId: string) {
    const session = this.requireSession(userId, sessionId)
    const ticket = this.tickets.issue(sessionId, userId, session.liveId)
    return {
      ticket: ticket.value,
      expiresAt: ticket.expiresAt,
      wsPath: `/api/live/sessions/${sessionId}/signal?ticket=${ticket.value}`,
    }
  }

  heartbeat(userId: string, sessionId: string, networkType: string) {
    this.requireSession(userId, sessionId)
    this.db
      .prepare(
        `UPDATE live_sessions
         SET client_last_seen_at = ?,
             client_network_type = COALESCE(NULLIF(?, ''), client_network_type),
             updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(Date.now(), trimToLength(networkType || '', 32), Date.now(), sessionId, userId)
    return { sessionId, alive: true }
  }

  consumeSignalTicket(ticket: string | null | undefined, sessionId: string) {
    return this.tickets.consume(ticket, sessionId)
  }

  requireSession(userId: string, sessionId: string): SessionRecord {
    const row = this.db
      .prepare(`SELECT id, user_id, live_id, call_mode, status FROM live_sessions WHERE id = ? AND user_id = ?`)
      .get(sessionId, userId) as any
    if (!row) throw new ValidationError('Live 会话不存在或无权访问')
    return {
      sessionId: row.id,
      userId: row.user_id,
      liveId: String(row.live_id || ''),
      callMode: row.call_mode,
      status: row.status,
    }
  }

  async getSession(userId: string, sessionId: string, syncUpstream: boolean) {
    const session = this.requireSession(userId, sessionId)
    if (syncUpstream && hasText(session.liveId)) {
      await this.syncSessionFromUpstream(sessionId, session.liveId)
    }
    return this.loadSessionView(userId, sessionId)
  }

  listSessions(userId: string, limit: number) {
    const safeLimit = Math.max(1, Math.min(limit || 20, 50))
    const rows = this.db
      .prepare(
        `SELECT * FROM live_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(userId, safeLimit) as SessionRow[]
    return rows.map(row => this.rowToSessionView(row))
  }

  async hangup(userId: string, sessionId: string, reason: string) {
    const session = this.requireSession(userId, sessionId)
    if (!isTerminalStatus(session.status)) {
      this.db
        .prepare(`UPDATE live_sessions SET status = 'ending', hangup_reason = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
        .run(hasText(reason) ? reason : 'user_end', Date.now(), sessionId, userId)
      if (hasText(session.liveId)) await this.syncSessionFromUpstream(sessionId, session.liveId)
    }
    return this.loadSessionView(userId, sessionId)
  }

  markSignalState(sessionId: string, userId: string, status: string, errorMessage: string | null) {
    this.db
      .prepare(
        `UPDATE live_sessions SET status = ?, error_message = COALESCE(?, error_message), updated_at = ? WHERE id = ? AND user_id = ?`,
      )
      .run(status, errorMessage, Date.now(), sessionId, userId)
  }

  recordEvent(sessionId: string, userId: string, direction: string, eventType: string, payload: unknown) {
    try {
      let serialized = '{}'
      if (typeof payload === 'string') serialized = payload.length > 2000 ? payload.slice(0, 2000) : payload
      else serialized = JSON.stringify(payload ?? {})
      this.db
        .prepare(
          `INSERT INTO live_events (id, session_id, user_id, direction, event_type, payload, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(crypto.randomUUID(), sessionId, userId, direction, eventType, serialized, Date.now())
    } catch (error) {
      console.debug(`[live] 事件落库跳过: ${(error as Error).message}`)
    }
  }

  /** 信令上游 WS 地址：{ws-base}/live/ws/live/connect?live_id=..&conn_id=.. */
  buildUpstreamWsUrl(liveId: string, connId: string) {
    const cfg = currentUpstream()
    const base = cfg.wsBaseUrl || httpToWs(cfg.baseUrl)
    return `${base}/live/ws/live/connect?live_id=${encodeURIComponent(liveId)}&conn_id=${encodeURIComponent(connId)}`
  }

  upstreamAuthHeaders(): Record<string, string> {
    const cfg = currentUpstream()
    return { [cfg.authHeader || 'Authorization']: `${cfg.authPrefix ?? ''}${cfg.apiKey}` }
  }

  // ---------- 内部 ----------

  private assertNoActiveSession(userId: string) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM live_sessions
         WHERE user_id = ?
           AND status NOT IN ('ended', 'failed', 'cancelled', 'closed')
           AND COALESCE(client_last_seen_at, created_at) > ?`,
      )
      .get(userId, Date.now() - ACTIVE_SESSION_WINDOW_MS) as { count: number }
    if (row.count > 0) {
      throw new ValidationError('已有实时通话正在连接或进行中，请先挂断后再发起新通话')
    }
  }

  private assertVoiceUsableForLive(userId: string, voiceId: string) {
    if (!hasText(voiceId)) return
    const row = this.db
      .prepare(`SELECT usage_scope, state FROM custom_voices WHERE voice_id = ? AND user_id = ?`)
      .get(voiceId, userId) as { usage_scope: string; state: string } | undefined
    if (!row) return
    if (row.usage_scope !== 'live') {
      throw new ValidationError('所选音色来自普通语音合成，不能用于实时数字人。请重新选择实时音色')
    }
    if (!['active', 'success'].includes(String(row.state).toLowerCase())) {
      throw new ValidationError('所选实时音色尚未可用，请重新克隆或选择其他音色')
    }
  }

  private async syncSessionFromUpstream(sessionId: string, liveId: string) {
    try {
      const cfg = currentUpstream()
      const upstream = await upstreamJson<any>(cfg, `/live/v1/lives/${encodeURIComponent(liveId)}`, {
        timeoutMs: UPSTREAM_TIMEOUT.query,
      })
      const live = upstream?.live || upstream || {}
      const status = firstText(text(live.status), 'unknown')
      const billedSeconds = intValue(live.billed_seconds, -1)
      const startTime = epochSecondsOrNull(live.start_time)
      const endTime = epochSecondsOrNull(live.end_time)
      this.db
        .prepare(
          `UPDATE live_sessions
           SET status = ?,
               billed_seconds = CASE WHEN ? >= 0 THEN ? ELSE billed_seconds END,
               credits_cost = COALESCE(?, credits_cost),
               trace_id = COALESCE(?, trace_id),
               hangup_reason = COALESCE(?, hangup_reason),
               live_json = ?,
               started_at = COALESCE(started_at, ?),
               ended_at = COALESCE(?, ended_at),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          status,
          billedSeconds,
          billedSeconds,
          numberOrNull(live.credits_cost),
          text(live.trace_id) || null,
          text(live.hangup_reason) || null,
          JSON.stringify(upstream || {}),
          startTime,
          endTime,
          Date.now(),
          sessionId,
        )
      this.recordEvent(sessionId, '', 'upstream', 'sync_live', upstream)
    } catch (error) {
      console.info(`[live] 同步上游会话失败 sessionId=${sessionId} liveId=${liveId}: ${(error as Error).message}`)
    }
  }

  private loadSessionView(userId: string, sessionId: string) {
    const row = this.db
      .prepare(`SELECT * FROM live_sessions WHERE id = ? AND user_id = ?`)
      .get(sessionId, userId) as SessionRow | undefined
    if (!row) throw new ValidationError('Live 会话不存在或无权访问')
    return this.rowToSessionView(row)
  }

  private sessionView(sessionId: string, userId: string, upstream: any) {
    const view = this.loadSessionView(userId, sessionId) as Record<string, any>
    view.upstream = upstream || {}
    return view
  }

  private rowToSessionView(row: SessionRow): Record<string, any> {
    const rtc = parseJson(row.rtc_json)
    return {
      sessionId: row.id,
      userId: row.user_id,
      liveId: row.live_id || '',
      callMode: row.call_mode,
      persona: row.persona,
      avatarUri: row.avatar_uri,
      voice: row.voice,
      knowledgeTitle: row.knowledge_title,
      knowledgeUri: row.knowledge_uri,
      knowledgeText: row.knowledge_text,
      status: row.status,
      rtc,
      rtcAppId: strOrNull(rtc?.app_id ?? rtc?.appId),
      rtcChannelId: strOrNull(rtc?.channel_id ?? rtc?.channelId),
      rtcUserId: strOrNull(rtc?.user_id ?? rtc?.userId),
      rtcToken: strOrNull(rtc?.token),
      rtcTokenExpireAt: rtc?.token_expire_at ?? rtc?.tokenExpireAt ?? null,
      billedSeconds: row.billed_seconds,
      creditsCost: row.credits_cost,
      contactId: row.contact_id,
      traceId: row.trace_id,
      hangupReason: row.hangup_reason,
      errorMessage: row.error_message,
      live: parseJson(row.live_json),
      createdAt: toIso(row.created_at),
      startedAt: toIso(row.started_at),
      endedAt: toIso(row.ended_at),
    }
  }
}

// ---------- 纯函数工具（移植自 Java 版） ----------

export function normalizeCallMode(value: string | null | undefined) {
  return String(value || '').toLowerCase() === 'video' ? 'video' : 'audio'
}

export function buildKnowledgePrompt(title: string | null, uri: string | null, inlineText: string | null) {
  const parts: string[] = []
  if (hasText(title)) parts.push(`【知识库】${title!.trim()}`)
  if (hasText(uri)) parts.push(`来源：${uri!.trim()}`)
  if (hasText(inlineText)) parts.push(inlineText!.trim())
  return parts.join('\n').trim()
}

export function composePersonaPrompt(persona: string, knowledgePrompt: string) {
  let result = persona.trim()
  if (hasText(knowledgePrompt)) result += `\n\n【知识库内容】\n${knowledgePrompt.trim()}`
  return trimToLength(result, MAX_PERSONA_CHARS)
}

export function composeGreetingInstruction(greetingInstruction: string | null, knowledgePrompt: string) {
  let base = hasText(greetingInstruction) ? greetingInstruction!.trim() : ''
  if (!hasText(base) && hasText(knowledgePrompt)) base = knowledgePrompt.trim()
  return trimToLength(base, MAX_GREETING_CHARS)
}

export function isTerminalStatus(status: string) {
  return ['ended', 'failed', 'cancelled', 'closed'].includes(String(status || '').toLowerCase())
}

export function normalizeVoice(value: string | null | undefined) {
  return hasText(value) ? value!.trim() : 'Tina'
}

function normalizeVoiceCloneName(value: string | null | undefined) {
  return hasText(value) ? value!.trim() : ''
}

function resolveVoiceCloneAudioUrl(source: string | null, publicBaseUrl: string) {
  if (!hasText(source)) throw new ValidationError('参考音频地址不能为空')
  const trimmed = source!.trim()
  if (trimmed.startsWith('data:')) {
    throw new ValidationError('声音复刻仅支持可公网访问的音频 URL，请先上传参考音频')
  }
  if (trimmed.startsWith('/uploads/')) {
    if (!publicBaseUrl) {
      throw new ValidationError('参考音频需要公网可访问：请先在 .env 配置 PUBLIC_BASE_URL 后重试')
    }
    return publicBaseUrl + trimmed
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new ValidationError('参考音频地址必须是公网可访问的 http(s) URL 或本站上传路径')
  }
  return trimmed
}

function normalizeVoiceList(upstream: any) {
  const voices: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const voice of OFFICIAL_VOICES) {
    voices.push({ ...voice })
    seen.add(String(voice.id).toLowerCase())
  }
  const upstreamVoices = upstream?.voices
  if (Array.isArray(upstreamVoices)) {
    for (const node of upstreamVoices) {
      const voice = firstText(text(node.voice), text(node.id), text(node.name))
      if (!hasText(voice) || seen.has(voice.toLowerCase())) continue
      seen.add(voice.toLowerCase())
      const item: Record<string, any> = { id: voice, name: voice, source: 'custom', state: 'active' }
      if (hasText(node.language)) item.language = node.language
      voices.push(item)
    }
  }
  return voices
}

function mergeStoredCustomVoices(catalog: Record<string, any>[], storedRows: any[]) {
  const merged: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const row of storedRows) {
    const voiceId = String(row.voice_id || '')
    if (!hasText(voiceId) || seen.has(voiceId.toLowerCase())) continue
    seen.add(voiceId.toLowerCase())
    const item: Record<string, any> = {
      id: voiceId,
      name: firstText(text(row.display_name), voiceId),
      language: '自定义',
      source: 'custom',
    }
    if (hasText(row.state)) item.state = row.state
    if (hasText(row.demo_audio_url)) item.demoAudio = row.demo_audio_url
    if (hasText(row.clone_error)) item.cloneError = row.clone_error
    if (row.created_at) item.createdAt = toIso(row.created_at)
    if (row.last_used_at) item.lastUsedAt = toIso(row.last_used_at)
    merged.push(item)
  }
  for (const item of catalog) {
    const voiceId = String(item.id || '')
    if (hasText(voiceId) && !seen.has(voiceId.toLowerCase())) {
      seen.add(voiceId.toLowerCase())
      merged.push(item)
    }
  }
  return merged
}

async function normalizeImageUriForUpstream(imageUri: string) {
  const trimmed = imageUri.trim()
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    return trimmed
  }
  if (trimmed.startsWith('/uploads/')) {
    const config = loadConfig()
    const safe = path.basename(trimmed)
    const file = path.join(config.uploadsDir, safe)
    if (!fs.existsSync(file)) return trimmed
    const mime = trimmed.toLowerCase().endsWith('.png')
      ? 'image/png'
      : trimmed.toLowerCase().endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg'
    const base64 = fs.readFileSync(file).toString('base64')
    return `data:${mime};base64,${base64}`
  }
  return trimmed
}

function httpToWs(url: string) {
  if (url.startsWith('https://')) return 'wss://' + url.slice('https://'.length)
  if (url.startsWith('http://')) return 'ws://' + url.slice('http://'.length)
  return 'wss://api.vidu.cn'
}

function hasText(value: string | null | undefined): value is string {
  return value != null && value.trim().length > 0
}

function text(...values: unknown[]) {
  for (const value of values) {
    if (value == null) continue
    const asString = String(value).trim()
    if (asString) return asString
  }
  return null
}

function firstText(...values: Array<string | null | undefined>) {
  for (const value of values) {
    if (hasText(value)) return value.trim()
  }
  return null
}

function strOrNull(value: unknown) {
  const asText = value == null ? null : String(value)
  return hasText(asText) ? asText : null
}

function numberOrNull(value: unknown) {
  if (value == null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function epochSecondsOrNull(value: unknown) {
  const asText = text(value)
  if (!asText || !/^\d+$/.test(asText)) return null
  return Number.parseInt(asText, 10) * 1000
}

function intValue(value: unknown, fallback: number) {
  if (value == null) return fallback
  if (typeof value === 'number') return Math.trunc(value)
  const parsed = Number.parseInt(String(value).trim(), 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function trimToLength(value: string | null | undefined, maxChars: number) {
  if (!hasText(value)) return ''
  const normalized = value!.trim()
  if (normalized.length <= maxChars) return normalized
  return normalized.slice(0, maxChars) + '\n\n[内容已截断]'
}

function putIfPresent(target: Record<string, unknown>, key: string, value: unknown) {
  if (value !== undefined && value !== null) target[key] = value
}

function parseJson(value: string | null): any {
  if (!value) return {}
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

function toIso(ms: number | null | undefined) {
  return ms ? new Date(ms).toISOString() : null
}

function uuidOrNull(value: string | null | undefined) {
  if (!hasText(value)) return null
  const trimmed = value!.trim()
  return /^[0-9a-fA-F-]{36}$/.test(trimmed) ? trimmed.toLowerCase() : null
}

export { UpstreamError }

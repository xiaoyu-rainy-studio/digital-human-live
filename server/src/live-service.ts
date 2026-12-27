import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buildCallPrompt, imageIssue } from '../../shared/call-input'
import { loadConfig } from './config'
import type { ContactService } from './contact-service'
import type { DB } from './db'
import { SignalTicketStore } from './ticket-store'
import { UPSTREAM_TIMEOUT, currentUpstream, upstreamJson, UpstreamError } from './upstream'

/** 业务校验失败 → HTTP 400 */
export class ValidationError extends Error {}
export class SessionNotFound extends ValidationError {}

const MAX_GREETING_CHARS = 2_000
const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
export const ACTIVE_SESSION_WINDOW_MS = 90_000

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
  contactId: string | null
  status: string
}

type CancelUnrecordedCall = (session: SessionRecord) => Promise<boolean>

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
  client_last_seen_at: number | null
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
  private readonly creating = new Map<string, string | null>()
  private readonly cloning = new Set<string>()
  private catalogRevision = 0

  constructor(
    private db: DB,
    private tickets: SignalTicketStore,
    private contacts: ContactService,
  ) {}

  // ---------- 会话 ----------

  isStartingCall(userId: string, contactId: string) {
    return this.creating.get(userId) === contactId
  }

  async createSession(userId: string, body: Record<string, any>, cancelUnrecorded: CancelUnrecordedCall) {
    // 上游返回前数据库还没有会话，两次并发点击也只能创建一次。
    if (this.creating.has(userId)) throw new ValidationError('正在创建通话，请稍候')
    this.creating.set(userId, uuidOrNull(text(body.contactId, body.contact_id)))
    try {
      return await this.createLive(userId, body, cancelUnrecorded)
    } finally {
      this.creating.delete(userId)
    }
  }

  private async createLive(userId: string, body: Record<string, any>, cancelUnrecorded: CancelUnrecordedCall) {
    const callMode = normalizeCallMode(text(body.callMode, body.call_mode))
    const requestedContact = text(body.contactId, body.contact_id)
    const contactId = uuidOrNull(requestedContact)
    const networkType = trimToLength(firstText(text(body.networkType), text(body.network_type)), 32)
    const persona = firstText(text(body.persona), text(body.avatarPersona))
    let imageUri = firstText(text(body.imageUri), text(body.image_uri), text(body.avatarUri))
    const knowledgeTitle = firstText(text(body.knowledgeTitle), text(body.knowledge_title))
    const knowledgeUri = firstText(text(body.knowledgeUri), text(body.knowledge_uri))
    const knowledgeText = firstText(text(body.knowledgeText), text(body.knowledge_text))
    const voice = normalizeVoice(text(body.voice))

    if (!hasText(persona)) throw new ValidationError('请填写数字人人设')
    if (!hasText(imageUri)) throw new ValidationError('请提供数字人头像图片地址')
    const invalidImage = imageIssue(imageUri)
    if (invalidImage) throw new ValidationError(invalidImage)
    const { prompt: personaPrompt, knowledge: knowledgePrompt, issue } = buildCallPrompt(persona, knowledgeTitle, knowledgeUri, knowledgeText)
    if (issue) throw new ValidationError(issue)
    const greetingInstruction = text(body.greetingInstruction, body.greeting_instruction)
    if (greetingInstruction && greetingInstruction.length > MAX_GREETING_CHARS) throw new ValidationError('开场白不能超过 2000 个字符')
    if (requestedContact && (!contactId || !this.db.prepare('SELECT 1 FROM contacts WHERE id = ? AND user_id = ?').get(contactId, userId))) {
      throw new ValidationError('关联的联系人已不存在，请重新选择或解除关联')
    }
    this.assertVoiceUsableForLive(userId, voice)
    await this.assertNoActiveSession(userId)
    imageUri = await normalizeImageUriForUpstream(imageUri)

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
    if (!hasText(liveId)) throw new UpstreamError('上游未返回通话 ID，无法确认创建结果。请先核对上游记录再重试。', 502, true)

    const sessionId = crypto.randomUUID()
    const now = Date.now()
    let view: Record<string, any>
    try {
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
          knowledgeText,
          text(live.status)?.toLowerCase() || 'created',
          JSON.stringify(rtc || {}),
          JSON.stringify(upstream || {}),
          contactId,
          now,
          hasText(networkType) ? networkType : null,
          now,
          now,
        )
      view = this.sessionView(sessionId, userId, upstream)
    } catch (error) {
      // 此时上游已经分配资源，不能等客户端用一个它从未收到的会话 ID 挂断。
      console.warn(`[live] 创建通话后本地写入失败，liveId=${liveId}`, error)
      const sent = await cancelUnrecorded({ sessionId, userId, liveId, callMode, contactId, status: 'created' })
      const result = sent ? '已尝试挂断，结果待确认' : '未能发送挂断请求'
      throw new UpstreamError(`本地通话记录保存失败，${result}。请先核对上游通话 ${liveId}，并检查本机存储空间。`, 502, true)
    }
    if (hasText(voice)) {
      try {
        this.db
          .prepare(
            `UPDATE custom_voices SET last_used_at = ?, updated_at = ?
             WHERE voice_id = ? AND user_id = ? AND usage_scope = 'live'`,
          )
          .run(now, now, voice, userId)
      } catch {
        console.warn(`[live] 更新音色使用时间失败，sessionId=${sessionId}`)
      }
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
    return view
  }

  async listVoices(userId: string) {
    const cfg = currentUpstream()
    const revision = this.catalogRevision
    let catalog = normalizeVoiceList(null)
    let customVoiceSyncSucceeded = true
    try {
      const upstream = await upstreamJson<any>(cfg, '/live/v1/voices', { timeoutMs: UPSTREAM_TIMEOUT.query })
      if (!Array.isArray(upstream?.voices)) throw new Error('音色列表格式无效')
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
    // 只用克隆结束后发起的查询校正结果。旧响应不能覆盖刚完成的克隆或另一窗口的同步。
    if (customVoiceSyncSucceeded && revision === this.catalogRevision) {
      const remote = new Map(catalog.map(item => [item.id.toLowerCase(), item]))
      for (const row of stored) {
        if (this.cloning.has(row.voice_id)) continue
        const match = remote.get(row.voice_id.toLowerCase())
        // processing 是尚未收到响应的本地请求（含旧版本中断的记录）。
        // pending 已被上游接收，有的目录只列已完成任务，缺席不代表可以重提。
        const state = match ? storedVoiceState(match.state) : row.state === 'processing' ? 'unknown' : row.state
        const demo = match?.demoAudio || row.demo_audio_url
        if (state === 'unknown' && !match) row.retryUnconfirmed = true
        if (state === row.state && demo === row.demo_audio_url) continue
        const error = state === 'failed' ? row.clone_error || '上游报告音色克隆失败' : null
        this.db.prepare(`UPDATE custom_voices SET state = ?, demo_audio_url = ?, clone_error = ?, updated_at = ?
          WHERE voice_id = ? AND user_id = ? AND usage_scope = 'live'`)
          .run(state, demo, error, Date.now(), row.voice_id, userId)
        Object.assign(row, { state, demo_audio_url: demo, clone_error: error })
      }
      this.catalogRevision++
    }
    for (const row of stored) {
      if (row.state === 'processing' && !this.cloning.has(row.voice_id) && !customVoiceSyncSucceeded) row.state = 'unknown'
    }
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
    const referenceText = text(body.text, body.referenceText, body.reference_text) || ''
    if (referenceText.length > 4096) throw new ValidationError('参考文本不能超过 4096 个字符')
    if (!hasText(voiceId)) throw new ValidationError('声音 ID 不能为空')
    if (!/^[A-Za-z0-9_]{1,64}$/.test(voiceId)) {
      throw new ValidationError('声音 ID 需为 1 到 64 位，仅允许英文字母、数字和下划线')
    }
    if (isOfficialVoice(voiceId)) throw new ValidationError('该 ID 属于官方音色，请更换声音 ID')
    const existing = this.db.prepare(
      `SELECT voice_id, user_id, state FROM custom_voices WHERE voice_id = ? COLLATE NOCASE`,
    ).get(voiceId) as { voice_id: string; user_id: string; state: string } | undefined
    const retry = existing?.state === 'failed' || (existing?.state === 'unknown' && body.retryUnconfirmed === true)
    if (existing && (existing.user_id !== userId || !retry || existing.voice_id !== voiceId)) {
      throw new ValidationError('该声音 ID 已被使用，请更换后重试')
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
           state = 'processing', clone_error = NULL, demo_audio_url = NULL, updated_at = excluded.updated_at
         WHERE custom_voices.user_id = excluded.user_id`,
      )
      .run(voiceId, userId, voiceId, audioUrl, referenceText, now, now)

    const cfg = currentUpstream()
    let upstream: any
    this.cloning.add(voiceId)
    try {
      upstream = await upstreamJson<any>(cfg, '/live/v1/voices/clone', {
        method: 'POST',
        body: payload,
        timeoutMs: UPSTREAM_TIMEOUT.cloneVoice,
      })
    } catch (error) {
      const state = error instanceof UpstreamError && error.outcomeUnknown ? 'unknown' : 'failed'
      this.db
        .prepare(`UPDATE custom_voices SET state = ?, clone_error = ?, updated_at = ? WHERE voice_id = ? AND user_id = ?`)
        .run(state, trimToLength((error as Error).message, 2000), Date.now(), voiceId, userId)
      throw error
    } finally {
      this.cloning.delete(voiceId)
      this.catalogRevision++
    }
    const demoAudio = voiceDemo(upstream)
    const state = voiceState(upstream, (upstream?.voice || demoAudio) ? 'active' : 'unknown')
    const cloneError = state === 'failed' ? text(upstream?.message, upstream?.voice?.message) || '上游报告音色克隆失败' : null
    this.db
      .prepare(`UPDATE custom_voices SET state = ?, demo_audio_url = ?, clone_error = ?, updated_at = ?
                WHERE voice_id = ? AND user_id = ?`)
      .run(storedVoiceState(state), demoAudio, cloneError, Date.now(), voiceId, userId)
    return {
      ...(upstream || {}),
      activationState: state,
      voice: voiceId,
      voiceId,
      audioUrl,
      text: referenceText,
    }
  }

  createSignalTicket(userId: string, sessionId: string) {
    const session = this.requireSession(userId, sessionId)
    if (isSignalClosed(session.status)) throw new ValidationError('实时会话已关闭')
    const ticket = this.tickets.issue(sessionId, userId, session.liveId)
    return {
      ticket: ticket.value,
      expiresAt: ticket.expiresAt,
      wsPath: `/api/live/sessions/${sessionId}/signal?ticket=${ticket.value}`,
    }
  }

  heartbeat(userId: string, sessionId: string, networkType: string) {
    const session = this.requireSession(userId, sessionId)
    if (isSignalClosed(session.status)) return { sessionId, alive: false }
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
      .prepare(`SELECT id, user_id, live_id, call_mode, contact_id, status FROM live_sessions WHERE id = ? AND user_id = ?`)
      .get(sessionId, userId) as any
    if (!row) throw new SessionNotFound('通话不存在或无权访问')
    return {
      sessionId: row.id,
      userId: row.user_id,
      liveId: String(row.live_id || ''),
      callMode: row.call_mode,
      contactId: row.contact_id,
      status: row.status,
    }
  }

  async getSession(userId: string, sessionId: string, syncUpstream: boolean): Promise<Record<string, any>> {
    const session = this.requireSession(userId, sessionId)
    if (syncUpstream && hasText(session.liveId)) {
      const syncSucceeded = await this.syncSessionFromUpstream(sessionId, session.liveId)
      return { ...this.loadSessionView(userId, sessionId), syncSucceeded }
    }
    const view = this.loadSessionView(userId, sessionId)
    if (session.contactId) {
      view.contactExists = Boolean(this.db.prepare('SELECT 1 FROM contacts WHERE id = ? AND user_id = ?').get(session.contactId, userId))
    }
    return view
  }

  listSessions(userId: string, limit: number, summary = false, before?: string) {
    const safeLimit = Math.max(1, Math.min(limit || 20, 50))
    const values: (string | number)[] = [userId]
    let cursor = ''
    if (before) {
      const anchor = this.db.prepare(
        'SELECT created_at, rowid AS position FROM live_sessions WHERE user_id = ? AND id = ?',
      ).get(userId, before) as { created_at: number; position: number } | undefined
      if (!anchor) throw new ValidationError('通话记录已变化，请刷新后重试')
      cursor = 'AND (created_at, rowid) < (?, ?)'
      values.push(anchor.created_at, anchor.position)
    }
    const page = `FROM live_sessions WHERE user_id = ? ${cursor} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    values.push(safeLimit)
    if (summary) {
      // 历史列表只取展示字段。数据库中的 billed_seconds 默认值 0 不代表上游确认了零秒。
      const rows = this.db.prepare(
        `SELECT id AS sessionId, live_id AS liveId, call_mode AS callMode, status, voice,
                substr(persona, 1, 201) AS persona, billed_seconds AS billedSeconds,
                hangup_reason AS hangupReason, error_message AS errorMessage, created_at, client_last_seen_at,
                contact_id AS contactId,
                (SELECT name FROM contacts WHERE id = live_sessions.contact_id AND user_id = live_sessions.user_id) AS contactName,
                EXISTS(SELECT 1 FROM contact_messages m WHERE m.session_id = live_sessions.id
                       AND m.contact_id = live_sessions.contact_id AND m.user_id = live_sessions.user_id
                       AND m.role IN ('user', 'assistant')) AS hasTranscript,
                CASE WHEN json_valid(live_json) THEN COALESCE(json_extract(live_json, '$.live.status'),
                                                               json_extract(live_json, '$.status')) END AS reportedStatus,
                CASE WHEN json_valid(live_json) THEN COALESCE(json_extract(live_json, '$.live.billed_seconds'),
                                                               json_extract(live_json, '$.billed_seconds')) END AS reportedSeconds
         ${page}`,
      ).all(...values) as Array<Pick<SessionRow, 'created_at' | 'client_last_seen_at' | 'status'> & {
        reportedSeconds: unknown; reportedStatus: string | null; hasTranscript: number
      }>
      return rows.map(({ created_at, client_last_seen_at, reportedSeconds, reportedStatus, ...row }) => ({
        ...row,
        hasTranscript: Boolean(row.hasTranscript),
        createdAt: toIso(created_at),
        billingConfirmed: billingConfirmed(reportedStatus, reportedSeconds),
        canRetryHangup: canRetryHangup(row.status, client_last_seen_at ?? created_at, reportedStatus),
      }))
    }
    const rows = this.db.prepare(`SELECT * ${page}`).all(...values) as SessionRow[]
    return rows.map(row => this.rowToSessionView(row))
  }

  beginHangup(userId: string, sessionId: string, reason: string) {
    const session = this.requireSession(userId, sessionId)
    if (session.status !== 'ending' && !isTerminalStatus(session.status)) {
      this.db
        .prepare(`UPDATE live_sessions SET status = 'ending', hangup_reason = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
        .run(hasText(reason) ? reason : 'user_end', Date.now(), sessionId, userId)
    }
    return session
  }

  markSignalState(sessionId: string, userId: string, status: string, errorMessage: string | null) {
    try {
      this.db.prepare(
        `UPDATE live_sessions SET status = ?, error_message = COALESCE(?, error_message), updated_at = ?
         WHERE id = ? AND user_id = ? AND status NOT IN ('ending', 'ended', 'closed', 'failed', 'cancelled', 'unconfirmed')`,
      ).run(status, errorMessage, Date.now(), sessionId, userId)
    } catch {
      console.warn(`[live] 无法更新信令状态，sessionId=${sessionId}`)
    }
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

  private async assertNoActiveSession(userId: string) {
    const active = this.db.prepare(
      `SELECT id, live_id, status, client_last_seen_at, created_at FROM live_sessions
       WHERE user_id = ? AND status NOT IN ('ended', 'failed', 'cancelled', 'closed', 'unconfirmed')
       ORDER BY created_at DESC LIMIT 1`,
    )
    const row = active.get(userId) as Pick<SessionRow, 'id' | 'live_id' | 'status' | 'client_last_seen_at' | 'created_at'> | undefined
    if (!row) return
    if (row.live_id && canRetryHangup(row.status, row.client_last_seen_at ?? row.created_at)) {
      // 挂断后的首次查询可能早于上游结算。重拨时再确认一次，避免被旧心跳挡住。
      await this.syncSessionFromUpstream(row.id, row.live_id)
      if (!active.get(userId)) return
      throw new ValidationError('上一通通话尚未确认结束，请在「历史」中同步状态或重试挂断')
    }
    throw new ValidationError('已有实时通话正在连接或进行中，请先挂断后再发起新通话')
  }

  private assertVoiceUsableForLive(userId: string, voiceId: string) {
    if (!hasText(voiceId) || isOfficialVoice(voiceId)) return
    const row = this.db
      .prepare(`SELECT usage_scope, state FROM custom_voices WHERE voice_id = ? COLLATE NOCASE AND user_id = ?`)
      .get(voiceId, userId) as { usage_scope: string; state: string } | undefined
    if (!row) return
    if (row.usage_scope !== 'live') {
      throw new ValidationError('所选音色来自普通语音合成，不能用于实时数字人。请重新选择实时音色')
    }
    if (!['active', 'success'].includes(String(row.state).toLowerCase())) {
      throw new ValidationError('所选音色尚未可用，请刷新音色目录或选择其他音色')
    }
  }

  private async syncSessionFromUpstream(sessionId: string, liveId: string) {
    try {
      const cfg = currentUpstream()
      const upstream = await upstreamJson<any>(cfg, `/live/v1/lives/${encodeURIComponent(liveId)}`, {
        timeoutMs: UPSTREAM_TIMEOUT.query,
      })
      const live = upstream?.live || upstream || {}
      const status = text(live.status)?.toLowerCase()
      if (!status) return false
      const billedSeconds = intValue(live.billed_seconds, -1)
      const startTime = epochSecondsOrNull(live.start_time)
      const endTime = epochSecondsOrNull(live.end_time)
      const result = this.db
        .prepare(
          `UPDATE live_sessions
           SET status = CASE WHEN status = 'ending' AND ? = 0 THEN status ELSE ? END,
               billed_seconds = CASE WHEN ? >= 0 THEN ? ELSE billed_seconds END,
               credits_cost = COALESCE(?, credits_cost),
               trace_id = COALESCE(?, trace_id),
               hangup_reason = COALESCE(?, hangup_reason),
               live_json = ?,
               started_at = COALESCE(started_at, ?),
               ended_at = COALESCE(?, ended_at),
               updated_at = ?
           WHERE id = ? AND (status NOT IN ('ended', 'closed', 'cancelled', 'failed') OR ? = 1)`,
        )
        .run(
          isTerminalStatus(status) ? 1 : 0,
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
          isTerminalStatus(status) ? 1 : 0,
        )
      this.recordEvent(sessionId, '', 'upstream', 'sync_live', upstream)
      if (result.changes > 0 && isTerminalStatus(status)) {
        try {
          this.contacts.recoverCallSummary(sessionId)
        } catch {
          // 摘要失败不影响已同步的状态和计费，下次同步时可重试。
          console.warn(`[live] 通话摘要暂未恢复，sessionId=${sessionId}`)
        }
      }
      return result.changes > 0
    } catch (error) {
      console.info(`[live] 同步上游会话失败 sessionId=${sessionId} liveId=${liveId}: ${(error as Error).message}`)
      return false
    }
  }

  private loadSessionView(userId: string, sessionId: string) {
    const row = this.db
      .prepare(`SELECT * FROM live_sessions WHERE id = ? AND user_id = ?`)
      .get(sessionId, userId) as SessionRow | undefined
    if (!row) throw new SessionNotFound('通话不存在或无权访问')
    return this.rowToSessionView(row)
  }

  private sessionView(sessionId: string, userId: string, upstream: any) {
    const view = this.loadSessionView(userId, sessionId) as Record<string, any>
    view.upstream = upstream || {}
    if (view.contactId) view.transcriptStorage = 'bridge'
    return view
  }

  private rowToSessionView(row: SessionRow): Record<string, any> {
    const rtc = parseJson(row.rtc_json)
    const live = parseJson(row.live_json)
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
      billingConfirmed: billingConfirmed(live?.live?.status ?? live?.status, live?.live?.billed_seconds ?? live?.billed_seconds),
      canRetryHangup: canRetryHangup(row.status, row.client_last_seen_at ?? row.created_at, live?.live?.status ?? live?.status),
      creditsCost: row.credits_cost,
      contactId: row.contact_id,
      traceId: row.trace_id,
      hangupReason: row.hangup_reason,
      errorMessage: row.error_message,
      live,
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

function isOfficialVoice(id: string) {
  return OFFICIAL_VOICES.some(voice => voice.id.toLowerCase() === id.toLowerCase())
}

export function isTerminalStatus(status: string) {
  return ['ended', 'failed', 'cancelled', 'closed'].includes(String(status || '').toLowerCase())
}

function canRetryHangup(status: string, lastSeen: number, reportedStatus?: string | null) {
  if (reportedStatus && isSignalClosed(String(reportedStatus).toLowerCase())) return false
  return !isTerminalStatus(status) && (status === 'ending' || lastSeen <= Date.now() - ACTIVE_SESSION_WINDOW_MS)
}

function billingConfirmed(status: string | null, seconds: unknown) {
  return isTerminalStatus(status || '') && /^\d+$/.test(String(seconds ?? '').trim())
}

export function isSignalClosed(status: string) {
  return isTerminalStatus(status) || status === 'ending' || status === 'unconfirmed'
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

function voiceDemo(node: any) {
  return text(node?.demo_audio, node?.demoAudio, node?.voice?.demo_audio, node?.voice?.demoAudio)
}

function storedVoiceState(state: string) {
  return state === 'processing' ? 'pending' : state
}

function voiceState(node: any, fallback = 'active') {
  if (node?.success === false) return 'failed'
  const state = text(node?.voice?.state, node?.voice?.status, node?.state, node?.status)?.toLowerCase()
  if (!state) return fallback
  if (['active', 'ready', 'success', 'completed', 'succeeded'].includes(state)) return 'active'
  if (['processing', 'pending', 'queued', 'running'].includes(state)) return 'processing'
  if (['failed', 'error', 'rejected'].includes(state)) return 'failed'
  return 'unknown'
}

function normalizeVoiceList(upstream: any) {
  const voices = new Map<string, Record<string, any>>()
  for (const voice of OFFICIAL_VOICES) voices.set(voice.id.toLowerCase(), { ...voice })
  for (const node of upstream?.voices ?? []) {
    const id = text(typeof node?.voice === 'string' ? node.voice : node?.voice?.id, node?.id, node?.name)
    if (!id) continue
    const key = id.toLowerCase()
    const item: Record<string, any> = voices.get(key) || { id, name: text(node.name) || id, source: 'custom' }
    item.state = voiceState(node)
    if (node.language && !item.language) item.language = text(node.language)
    const demo = voiceDemo(node)
    if (demo) item.demoAudio = demo
    voices.set(key, item)
  }
  return [...voices.values()]
}

function mergeStoredCustomVoices(catalog: Record<string, any>[], storedRows: any[]) {
  const merged: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const row of storedRows) {
    const voiceId = String(row.voice_id || '')
    if (!hasText(voiceId) || isOfficialVoice(voiceId) || seen.has(voiceId.toLowerCase())) continue
    seen.add(voiceId.toLowerCase())
    const item: Record<string, any> = {
      id: voiceId,
      name: firstText(text(row.display_name), voiceId),
      language: '自定义',
      source: 'custom',
    }
    if (hasText(row.state)) item.state = row.state === 'pending' ? 'processing' : row.state
    if (hasText(row.demo_audio_url)) item.demoAudio = row.demo_audio_url
    if (hasText(row.clone_error)) item.cloneError = row.clone_error
    if (row.retryUnconfirmed) item.retryUnconfirmed = true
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
    if (!fs.existsSync(file)) throw new ValidationError('形象图片已不存在，请重新选择图片')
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

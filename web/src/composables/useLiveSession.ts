import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { api, wsUrl } from '../api/client'
import type {
  LiveCallMode,
  LiveCreateSessionInput,
  LiveRtcInfo,
  LiveSession,
  LiveSignalTicket,
  LiveTranscriptItem,
  LiveVoiceCatalog,
  LiveVoiceOption,
} from '../types'

type LiveState =
  | 'idle'
  | 'creating'
  | 'connecting_signal'
  | 'joining_rtc'
  | 'waiting_ready'
  | 'ready'
  | 'ending'
  | 'ended'
  | 'failed'

export interface UseLiveSessionOptions {
  onCallStarted?: (session: LiveSession) => void
  onCallEnded?: (payload: { session: LiveSession | null; transcripts: LiveTranscriptItem[]; durationSeconds: number }) => void
}

interface RuntimeRtcAdapter {
  join(rtc: LiveRtcInfo, callMode: LiveCallMode, remoteVideo?: HTMLVideoElement | null, localVideo?: HTMLVideoElement | null): Promise<void>
  leave(): Promise<void>
  setMicEnabled(enabled: boolean): Promise<void>
  setCameraEnabled(enabled: boolean): Promise<void>
}

const DEFAULT_ALIRTC_SDK_URL = 'https://g.alicdn.com/apsara-media-box/imp-web-rtc/7.1.9/aliyun-rtc-sdk.js'
const DEFAULT_ALIRTC_GSLB = ['https://rgslb.rtc.aliyuncs.com']
const HEARTBEAT_INTERVAL_MS = 25_000

function safeId(prefix: string) {
  if ('randomUUID' in crypto) return `${prefix}_${crypto.randomUUID()}`
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

function rtcFromSession(session: LiveSession): LiveRtcInfo {
  const rtc: LiveRtcInfo = { ...(session.rtc || {}) }
  if (session.rtcAppId) {
    rtc.appId = session.rtcAppId
    rtc.app_id ??= session.rtcAppId
  }
  if (session.rtcChannelId) {
    rtc.channelId = session.rtcChannelId
    rtc.channel_id ??= session.rtcChannelId
  }
  if (session.rtcUserId) {
    rtc.userId = session.rtcUserId
    rtc.user_id ??= session.rtcUserId
  }
  if (session.rtcToken) rtc.token = session.rtcToken
  if (session.rtcTokenExpireAt) rtc.tokenExpireAt = session.rtcTokenExpireAt
  return rtc
}

function normalizeRtcTimestamp(value?: number | string) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000)
  }
  return Math.floor(Date.now() / 1000) + 24 * 60 * 60
}

function decodeRtcTokenPayload(token?: string) {
  if (!token) return null
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const raw = atob(padded)
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

function textOf(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeGslb(value: unknown) {
  if (Array.isArray(value)) {
    const urls = value.map(item => textOf(item)).filter(Boolean) as string[]
    if (urls.length) return urls
  }
  const url = textOf(value)
  return url ? [url] : DEFAULT_ALIRTC_GSLB
}

function buildLegacyAliRtcAuthInfo(rtc: LiveRtcInfo) {
  const token = textOf(rtc.token)
  const decoded = decodeRtcTokenPayload(token)
  const appId = textOf(rtc.app_id || rtc.appId || decoded?.appid || decoded?.appId)
  const channelId = textOf(rtc.channel_id || rtc.channelId || decoded?.channelid || decoded?.channelId)
  const userId = textOf(rtc.user_id || rtc.userId || decoded?.userid || decoded?.userId)
  const nonce = textOf(rtc.nonce || decoded?.nonce)
  const tokenForAuthInfo = textOf(decoded?.token) || token
  const gslb = normalizeGslb(rtc.gslb || decoded?.gslb)
  const timestamp = normalizeRtcTimestamp(
    rtc.timestamp
      || rtc.tokenExpireAt
      || rtc.token_expire_at
      || (typeof decoded?.timestamp === 'number' || typeof decoded?.timestamp === 'string' ? decoded.timestamp : undefined),
  )
  return { appid: appId, channel: channelId, userid: userId, nonce, token: tokenForAuthInfo, timestamp, gslb }
}

function isLocalDebugHost() {
  if (typeof window === 'undefined') return false
  const host = window.location.hostname
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return true
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true
  return false
}

function describeRtcError(error: any, fallback = '实时音视频调用失败') {
  const raw = error?.message || error?.msg || error?.errorMsg || error?.reason || error?.error
  const code = error?.code ?? error?.errCode ?? error?.error_code
  const parts = [raw || fallback]
  if (code !== undefined && code !== null && code !== '') parts.push(`code=${code}`)
  return parts.join(' ')
}

function hasVisibleVideoFrame(video: HTMLVideoElement) {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return false
  if (video.getVideoPlaybackQuality().totalVideoFrames === 0) return false
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 32
    canvas.height = 18
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return false
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let visible = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 22) visible += 1
    }
    return visible >= canvas.width * canvas.height * 0.03
  } catch {
    return false
  }
}

async function loadAliRtcSdk() {
  const sdkUrl = (import.meta.env.VITE_ALIRTC_SDK_URL as string | undefined)?.trim() || DEFAULT_ALIRTC_SDK_URL
  const win = window as any
  if (win.AliRtcEngine || win.AliRTC || win.AliRtc) return
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-alirtc-sdk="true"]')
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error('AliRTC SDK 加载失败')), { once: true })
      return
    }
    const script = document.createElement('script')
    script.src = sdkUrl
    script.async = true
    script.dataset.alirtcSdk = 'true'
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('AliRTC SDK 加载失败'))
    document.head.appendChild(script)
  })
}

async function ensureAliRtcSupport(client: any, callMode: LiveCallMode) {
  const supportOptions = { isDebug: isLocalDebugHost(), isReceiveOnly: false, customPlay: false }
  if (typeof client.setAudioOnlyMode === 'function') {
    await client.setAudioOnlyMode(callMode === 'audio')
  }
  const supportChecker = typeof client.isSupport === 'function'
    ? client.isSupport.bind(client)
    : typeof client.isSupported === 'function'
      ? client.isSupported.bind(client)
      : null
  if (!supportChecker) return
  const result = await supportChecker(supportOptions)
  if (result && (result.support === false || result.isSupported === false)) {
    throw new Error(result.message || '当前浏览器不支持阿里云 RTC Web SDK，请更换浏览器或改用 HTTPS 环境')
  }
}

function createAliRtcAdapter(onDiagnostic: (message: string) => void): RuntimeRtcAdapter {
  let client: any = null
  const mediaListeners: Array<() => void> = []
  function watchVideo(video: HTMLVideoElement | null | undefined, label: string) {
    if (!video) return
    const onPlaying = () => onDiagnostic(`${label}开始播放 ${video.videoWidth}×${video.videoHeight}`)
    const onError = () => onDiagnostic(`${label}播放失败：${video.error?.message || '未知媒体错误'}`)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('error', onError)
    mediaListeners.push(() => {
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('error', onError)
    })
  }
  async function callRtc(methodName: string, ...args: unknown[]) {
    const activeClient = client
    const method = activeClient?.[methodName]
    if (!activeClient) throw new Error('RTC 客户端未初始化')
    if (typeof method !== 'function') throw new Error(`AliRTC SDK 缺少 ${methodName} 方法`)
    try {
      const result = await method.apply(activeClient, args)
      if (result === false || (methodName.endsWith('ViewConfig') && typeof result === 'number' && result !== 0)) {
        throw new Error(`${methodName} 返回失败：${String(result)}`)
      }
      return result
    } catch (error) {
      console.warn(`[live] AliRTC ${methodName} failed`, error)
      throw new Error(describeRtcError(error, `AliRTC ${methodName} 调用失败`))
    }
  }
  return {
    async join(rtc, callMode, remoteVideo, localVideo) {
      watchVideo(remoteVideo, '数字人画面')
      if (callMode === 'video') watchVideo(localVideo, '本机预览')
      await loadAliRtcSdk()
      const win = window as any
      const Ctor = win.AliRtcEngine || win.AliRTC || win.AliRtc
      if (!Ctor) throw new Error('当前 AliRTC SDK 未暴露可识别的构造器')
      if (typeof Ctor.getInstance === 'function') client = Ctor.getInstance()
      else if (typeof Ctor.createClient === 'function') client = Ctor.createClient()
      else client = new Ctor()

      await ensureAliRtcSupport(client, callMode)
      if (typeof client.setChannelProfile === 'function') await client.setChannelProfile('interactive_live')
      if (typeof client.setClientRole === 'function') await client.setClientRole('interactive')
      if (typeof client.setDefaultSubscribeAllRemoteAudioStreams === 'function') {
        await client.setDefaultSubscribeAllRemoteAudioStreams(true)
      }
      if (typeof client.setDefaultSubscribeAllRemoteVideoStreams === 'function') {
        await client.setDefaultSubscribeAllRemoteVideoStreams(true)
      }
      if (typeof client.on === 'function') {
        const bindRemoteVideo = (userId: string, streamType: 1 | 2 = 1) => {
          if (!userId || !remoteVideo || typeof client.setRemoteViewConfig !== 'function') return
          remoteVideo.autoplay = true
          remoteVideo.playsInline = true
          remoteVideo.muted = true
          void callRtc('setRemoteViewConfig', remoteVideo, userId, streamType)
            .then(() => onDiagnostic(`数字人视频已绑定（流类型 ${streamType}）`))
            .catch(error => onDiagnostic(describeRtcError(error, '数字人视频绑定失败')))
        }
        client.on('remoteUserOnLineNotify', () => {
          onDiagnostic('RTC 远端用户已入会')
        })
        client.on('remoteUserOffLineNotify', (userId: string) => {
          if (userId && typeof client.setRemoteViewConfig === 'function') client.setRemoteViewConfig(null, userId, 1)
        })
        client.on('videoSubscribeStateChanged', (userId: string, _oldState: unknown, newState: unknown) => {
          const normalizedState = Number(newState)
          onDiagnostic(`数字人视频订阅状态：${String(newState)}`)
          if ((normalizedState === 3 || newState === 'subscribed') && remoteVideo && typeof client.setRemoteViewConfig === 'function') {
            bindRemoteVideo(userId, 1)
          }
        })
        client.on('screenShareSubscribeStateChanged', (userId: string, _oldState: unknown, newState: unknown) => {
          const normalizedState = Number(newState)
          if ((normalizedState === 3 || newState === 'subscribed') && remoteVideo && typeof client.setRemoteViewConfig === 'function') {
            bindRemoteVideo(userId, 2)
          }
        })
      }
      const token = rtc.token
      const userId = rtc.user_id || rtc.userId
      if (!token || !userId) throw new Error('RTC 入会信息不完整')
      if (typeof client.joinChannel !== 'function') throw new Error('AliRTC SDK 缺少 joinChannel 方法')
      try {
        await client.joinChannel(token, userId)
      } catch (singleTokenError) {
        const authInfo = buildLegacyAliRtcAuthInfo(rtc)
        if (!authInfo.appid || !authInfo.channel || !authInfo.userid || !authInfo.nonce || !authInfo.token) {
          throw singleTokenError
        }
        await client.joinChannel(authInfo, userId).catch((authInfoError: any) => {
          throw new Error(describeRtcError(authInfoError, describeRtcError(singleTokenError, 'AliRTC 入会失败')))
        })
      }
      onDiagnostic('RTC 已入会')
      await callRtc('publishLocalAudioStream', true)
      if (callMode === 'video') {
        if (localVideo) {
          await callRtc('setLocalViewConfig', localVideo, 1)
          onDiagnostic('本机预览已绑定')
        }
        await callRtc('publishLocalVideoStream', true)
        onDiagnostic('摄像头视频已发布')
      }
    },
    async leave() {
      mediaListeners.splice(0).forEach(remove => remove())
      if (!client) return
      await callRtc('leaveChannel')
      client = null
    },
    async setMicEnabled(enabled) {
      await callRtc('publishLocalAudioStream', enabled)
    },
    async setCameraEnabled(enabled) {
      await callRtc('publishLocalVideoStream', enabled)
    },
  }
}

export function useLiveSession(options: UseLiveSessionOptions = {}) {
  const state = ref<LiveState>('idle')
  const errorText = ref('')
  const session = ref<LiveSession | null>(null)
  const wsReady = ref(false)
  const rtcReady = ref(false)
  const controlReady = ref(false)
  const micEnabled = ref(true)
  const cameraEnabled = ref(true)
  const transcripts = ref<LiveTranscriptItem[]>([])
  const voiceOptions = ref<LiveVoiceOption[]>([])
  const voiceCatalogReady = ref(false)
  const form = reactive<LiveCreateSessionInput>({
    callMode: 'audio',
    persona: '你是一个友好的数字人，请自然地与用户实时互动。回答要自然、简洁、像真人对话。',
    imageUri: '',
    voice: 'Tina',
    knowledgeTitle: '',
    knowledgeUri: '',
    knowledgeText: '',
    enableTranscription: true,
    contactId: '',
  })

  let ws: WebSocket | null = null
  let seq = 1
  let callGeneration = 0
  let heartbeatTimer: number | null = null
  let connInitRetryTimer: number | null = null
  let videoFrameTimer: number | null = null
  let callStartedAt = 0
  const rtc = createAliRtcAdapter(message => pushTranscript('system', message))

  const canStart = computed(() => state.value === 'idle' || state.value === 'ended' || state.value === 'failed')
  const canInteract = computed(() => wsReady.value && (state.value === 'ready' || state.value === 'waiting_ready'))
  const inCall = computed(() => !['idle', 'ended', 'failed'].includes(state.value))
  const resolvedVoiceOptions = computed(() => {
    const list = voiceOptions.value.length ? voiceOptions.value : [{ id: 'Tina', name: 'Tina', language: 'zh' }]
    return list.some(option => option.id === 'Tina')
      ? list
      : [{ id: 'Tina', name: 'Tina', language: 'zh' }, ...list]
  })

  function pushTranscript(role: LiveTranscriptItem['role'], text: string) {
    transcripts.value.push({ id: safeId('tr'), role, text, at: Date.now() })
  }

  function markCallCancelled() {
    callGeneration += 1
    return callGeneration
  }

  function startHeartbeat(sessionId: string) {
    stopHeartbeat()
    heartbeatTimer = window.setInterval(() => {
      void api(`/api/live/sessions/${sessionId}/heartbeat`, {
        method: 'POST',
        body: { networkType: (navigator as any)?.connection?.effectiveType || '' },
      }).catch(() => undefined)
    }, HEARTBEAT_INTERVAL_MS)
  }

  function stopHeartbeat() {
    if (heartbeatTimer != null) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  async function teardownLocalCall() {
    stopHeartbeat()
    if (videoFrameTimer != null) {
      window.clearTimeout(videoFrameTimer)
      videoFrameTimer = null
    }
    closeSignal()
    await cleanupRtc()
  }

  async function requestRemoteHangup(currentSession: LiveSession, reason: string) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        sendRaw({
          type: 5,
          live_id: currentSession.liveId,
          seq_id: seq++,
          payload: { hangup: { hangup_reason: reason } },
        })
      } catch {
        // 信令不可用时继续走 HTTP 挂断
      }
    }
    return hangupSessionRequest(currentSession.sessionId, reason)
  }

  async function start(remoteVideo?: HTMLVideoElement | null, localVideo?: HTMLVideoElement | null) {
    if (!canStart.value) return
    if (form.callMode === 'video') {
      remoteVideo ??= document.querySelector<HTMLVideoElement>('.stage-video')
      localVideo ??= document.querySelector<HTMLVideoElement>('.local-video')
      if (!remoteVideo || !localVideo) {
        errorText.value = '视频播放器尚未就绪，请刷新页面后重试。'
        return
      }
    }
    const generation = markCallCancelled()
    errorText.value = ''
    transcripts.value = []
    wsReady.value = false
    rtcReady.value = false
    controlReady.value = false
    micEnabled.value = true
    cameraEnabled.value = true
    callStartedAt = Date.now()
    state.value = 'creating'
    try {
      const created = await api<LiveSession>('/api/live/sessions', {
        method: 'POST',
        body: {
          ...form,
          contactId: form.contactId || undefined,
          knowledgeText: (form.knowledgeText || '').trim() || undefined,
          knowledgeTitle: (form.knowledgeTitle || '').trim() || undefined,
          greetingInstruction: (form.greetingInstruction || '').trim() || undefined,
        },
      })
      session.value = created
      if (generation !== callGeneration) {
        await hangupSessionRequest(created.sessionId, 'user_end').catch(() => undefined)
        await teardownLocalCall()
        state.value = 'ended'
        return
      }
      pushTranscript('system', `Live 已创建：${created.liveId}`)
      options.onCallStarted?.(created)
      state.value = 'connecting_signal'
      await connectSignal(created)
      if (generation !== callGeneration) {
        await hangupSessionRequest(created.sessionId, 'user_end').catch(() => undefined)
        await teardownLocalCall()
        state.value = 'ended'
        return
      }
      state.value = 'joining_rtc'
      sendConnInit()
      let rtcJoinTimer: number | undefined
      try {
        await Promise.race([
          rtc.join(rtcFromSession(created), form.callMode, remoteVideo, localVideo),
          new Promise<never>((_, reject) => {
            rtcJoinTimer = window.setTimeout(() => reject(new Error('RTC 入会超时，请检查浏览器麦克风权限和网络')), 10_000)
          }),
        ])
      } finally {
        if (rtcJoinTimer !== undefined) window.clearTimeout(rtcJoinTimer)
      }
      if (generation !== callGeneration) {
        await hangupSessionRequest(created.sessionId, 'user_end').catch(() => undefined)
        await teardownLocalCall()
        state.value = 'ended'
        return
      }
      rtcReady.value = true
      state.value = controlReady.value ? 'ready' : 'waiting_ready'
      startHeartbeat(created.sessionId)
      if (form.callMode === 'video' && remoteVideo) {
        videoFrameTimer = window.setTimeout(async () => {
          videoFrameTimer = null
          if (generation !== callGeneration || !inCall.value) return
          if (hasVisibleVideoFrame(remoteVideo)) return
          const frames = remoteVideo.getVideoPlaybackQuality().totalVideoFrames
          const message = `15 秒内未检测到可见的数字人画面（已解码 ${frames} 帧），已自动挂断以避免继续扣费。请查看上方 RTC 诊断记录。`
          await hangup()
          errorText.value = message
          pushTranscript('system', message)
        }, 15_000)
      }
    } catch (error: any) {
      state.value = 'failed'
      errorText.value = describeRtcError(error, '启动实时数字人失败')
      pushTranscript('system', errorText.value)
      if (session.value) {
        await hangupSessionRequest(session.value.sessionId, 'client_start_failed').catch(() => undefined)
      }
      closeSignal()
      await cleanupRtc()
    }
  }

  async function loadVoiceOptions(force = false) {
    if (!force && voiceCatalogReady.value && voiceOptions.value.length) {
      return voiceOptions.value
    }
    try {
      const catalog = await api<LiveVoiceCatalog>('/api/live/voices')
      voiceOptions.value = Array.isArray(catalog?.voices) && catalog.voices.length
        ? catalog.voices
        : [{ id: 'Tina', name: 'Tina', language: 'zh' }]
      if (!form.voice || form.voice === 'Tina') {
        form.voice = catalog?.defaultVoiceId || form.voice || 'Tina'
      }
    } catch {
      voiceOptions.value = [{ id: 'Tina', name: 'Tina', language: 'zh' }]
    } finally {
      voiceCatalogReady.value = true
    }
    return voiceOptions.value
  }

  async function cloneVoice(input: { audioUrl: string; voice: string; text?: string }) {
    const created = await api<Record<string, unknown>>('/api/live/voices/clone', { method: 'POST', body: input })
    voiceCatalogReady.value = false
    await loadVoiceOptions(true)
    const voiceId = input.voice.trim()
    if (voiceId) {
      if (!voiceOptions.value.some(option => option.id === voiceId)) {
        voiceOptions.value = [{ id: voiceId, name: voiceId }, ...voiceOptions.value]
      }
      form.voice = voiceId
    }
    return created
  }

  async function connectSignal(activeSession: LiveSession) {
    const ticket = await api<LiveSignalTicket>(`/api/live/sessions/${encodeURIComponent(activeSession.sessionId)}/signal-ticket`, { method: 'POST' })
    await new Promise<void>((resolve, reject) => {
      const signal = new WebSocket(wsUrl(ticket.wsPath))
      ws = signal
      signal.onopen = () => {
        wsReady.value = true
        resolve()
      }
      signal.onerror = () => reject(new Error('信令连接失败，请检查会话状态或网络连通性'))
      signal.onmessage = event => {
        if (signal === ws) handleSignal(String(event.data || ''))
      }
      signal.onclose = () => {
        if (signal !== ws) return
        clearConnInitRetry()
        wsReady.value = false
        if (state.value !== 'ending' && state.value !== 'ended') pushTranscript('system', '信令连接已断开')
      }
    })
  }

  function handleSignal(raw: string) {
    try {
      const data = JSON.parse(raw)
      const ack = data?.payload?.conn_init_ack
      if (ack) {
        if (ack.success) {
          clearConnInitRetry()
          controlReady.value = true
          state.value = rtcReady.value ? 'ready' : 'joining_rtc'
          pushTranscript('system', '控制链路已就绪')
        } else if (ack.error_code === 'NOT_READY') {
          state.value = rtcReady.value ? 'waiting_ready' : 'joining_rtc'
          pushTranscript('system', '数字人渲染侧准备中，稍后自动重试')
          if (connInitRetryTimer == null) {
            const signal = ws
            connInitRetryTimer = window.setTimeout(() => {
              connInitRetryTimer = null
              if (signal === ws && signal?.readyState === WebSocket.OPEN && inCall.value && state.value !== 'ending') {
                sendConnInit()
              }
            }, 2500)
          }
        } else {
          throw new Error(ack.error_msg || ack.error_code || '控制链路初始化失败')
        }
        return
      }
      if (data?.type === 6) {
        state.value = 'ended'
        pushTranscript('system', `服务端已挂断：${data?.payload?.hangup?.hangup_reason || 'unknown'}`)
        void refreshSession(true)
        return
      }
      const text = data?.payload?.text || data?.payload?.transcript || data?.payload?.content
      if (text) pushTranscript(data?.payload?.role === 'user' ? 'user' : 'avatar', String(text))
    } catch (error: any) {
      pushTranscript('system', raw)
      if (error?.message) errorText.value = error.message
    }
  }

  function sendConnInit() {
    sendRaw({
      type: 1,
      live_id: session.value?.liveId,
      seq_id: seq++,
      payload: { conn_init: { version: 1 } },
    })
  }

  function sendText(content: string) {
    const text = content.trim()
    if (!text) return
    pushTranscript('user', text)
    sendRaw({
      type: 99,
      live_id: session.value?.liveId,
      seq_id: seq++,
      payload: {
        text_msg: {
          msg_id: safeId('msg'),
          content: text,
          timestamp: Date.now(),
        },
      },
    })
  }

  function interrupt() {
    sendRaw({ type: 7, live_id: session.value?.liveId, seq_id: seq++, payload: {} })
    pushTranscript('system', '已发送打断')
  }

  async function hangup() {
    const currentSession = session.value
    markCallCancelled()
    stopHeartbeat()
    if (!currentSession) {
      state.value = 'ended'
      await teardownLocalCall()
      return
    }
    state.value = 'ending'
    try {
      session.value = await requestRemoteHangup(currentSession, 'user_end')
      state.value = 'ended'
      pushTranscript('system', '会话已结束')
    } catch (error: any) {
      errorText.value = describeRtcError(error, '挂断失败')
      state.value = 'failed'
    } finally {
      await teardownLocalCall()
    }
  }

  async function refreshSession(sync = false) {
    if (!session.value) return
    session.value = await api<LiveSession>(`/api/live/sessions/${encodeURIComponent(session.value.sessionId)}${sync ? '?sync=true' : ''}`)
  }

  function sendRaw(payload: unknown) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('信令连接未就绪')
    }
    ws.send(JSON.stringify(payload))
  }

  async function setMicEnabled(enabled: boolean) {
    const previous = micEnabled.value
    try {
      await rtc.setMicEnabled(enabled)
      micEnabled.value = enabled
      errorText.value = ''
    } catch (error: any) {
      micEnabled.value = previous
      errorText.value = describeRtcError(error, '麦克风切换失败，请检查浏览器麦克风权限和设备占用情况')
      pushTranscript('system', errorText.value)
      throw error
    }
  }

  async function setCameraEnabled(enabled: boolean) {
    const previous = cameraEnabled.value
    try {
      await rtc.setCameraEnabled(enabled)
      cameraEnabled.value = enabled
      errorText.value = ''
    } catch (error: any) {
      cameraEnabled.value = previous
      errorText.value = describeRtcError(error, '摄像头切换失败，请检查浏览器摄像头权限和设备占用情况')
      pushTranscript('system', errorText.value)
      throw error
    }
  }

  function closeSignal() {
    clearConnInitRetry()
    if (ws) {
      ws.close()
      ws = null
    }
    wsReady.value = false
  }

  function clearConnInitRetry() {
    if (connInitRetryTimer == null) return
    window.clearTimeout(connInitRetryTimer)
    connInitRetryTimer = null
  }

  async function cleanupRtc() {
    await rtc.leave().catch(() => undefined)
    rtcReady.value = false
    const endedSession = session.value
    const durationSeconds = callStartedAt ? Math.max(1, Math.round((Date.now() - callStartedAt) / 1000)) : 0
    if (endedSession && ['ended', 'failed'].includes(state.value)) {
      options.onCallEnded?.({ session: endedSession, transcripts: [...transcripts.value], durationSeconds })
    }
    callStartedAt = 0
  }

  onBeforeUnmount(() => {
    void hangup().catch(() => undefined)
  })

  return {
    form,
    state,
    errorText,
    session,
    wsReady,
    rtcReady,
    micEnabled,
    cameraEnabled,
    transcripts,
    voiceOptions: resolvedVoiceOptions,
    canStart,
    canInteract,
    inCall,
    loadVoiceOptions,
    cloneVoice,
    start,
    sendText,
    interrupt,
    hangup,
    refreshSession,
    setMicEnabled,
    setCameraEnabled,
  }
}

async function hangupSessionRequest(sessionId: string, reason: string) {
  return api<LiveSession>(`/api/live/sessions/${encodeURIComponent(sessionId)}/hangup`, {
    method: 'POST',
    body: { reason },
  })
}

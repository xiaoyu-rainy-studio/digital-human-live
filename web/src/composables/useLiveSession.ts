import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { liveApi } from '../api/live'
import { connectLiveSignal, type SignalConnection } from '../api/signal'
import { readDialogue, validTranscriptId } from '../../../shared/transcript'
import { buildCallPrompt, imageIssue } from '../../../shared/call-input'
import type { LiveCreateSessionInput, LiveSession, LiveTranscriptItem, LiveVoiceOption } from '../types'
import { isVoiceUnavailable } from '../utils/voice'
import { createAliRtcAdapter, describeRtcError, rtcFromSession, watchFirstFrame, type RuntimeRtcAdapter } from './aliRtc'

export const stateText = {
  idle: '待开始',
  preparing: '正在检查音视频环境…',
  creating: '正在创建通话…',
  connecting_signal: '正在连接…',
  joining_rtc: '正在接入音视频…',
  waiting_ready: '等待数字人就绪…',
  ready: '通话中',
  ending: '正在挂断…',
  ended: '已结束',
  failed: '通话失败',
}

interface SessionOptions {
  providerConfigured: () => boolean
  onSessionsChanged: () => void
  onCallEnded: (session: LiveSession) => void
  onUnconfirmed: (session: LiveSession, item: LiveTranscriptItem) => void
  onLocalTranscript: (sessionId: string, item: LiveTranscriptItem, index: number) => void
}

interface Call {
  rtc: RuntimeRtcAdapter
  signal?: SignalConnection
  controlReady: boolean
  heartbeat?: number
  checkingHeartbeat?: boolean
  initRetry?: number
  readyTimeout?: number
  remoteVideo?: HTMLVideoElement | null
  stopFrameWatch?: () => void
  deviceTimers: Partial<Record<'mic' | 'camera', number>>
  messages: Set<string>
  pendingText?: { msgId: string; complete: (received: boolean) => void }
  seq: number
}

function safeId(prefix: string) {
  if ('randomUUID' in crypto) return `${prefix}_${crypto.randomUUID()}`
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string) {
  let timer: number | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    window.clearTimeout(timer)
  }
}

export function useLiveSession(options: SessionOptions) {
  const state = ref<keyof typeof stateText>('idle')
  const errorText = ref('')
  const session = ref<LiveSession | null>(null)
  const wsReady = ref(false)
  const rtcReady = ref(false)
  const micEnabled = ref(true)
  const cameraEnabled = ref(true)
  const micBusy = ref(false)
  const cameraBusy = ref(false)
  const imageBusy = ref(false)
  const imageInvalid = ref(false)
  const imagePreview = ref('')
  const contactMissing = ref(false)
  const creating = ref(false)
  const connectionLost = ref(false)
  let uncertainEnd = false
  const sendingText = ref(false)
  const transcripts = ref<LiveTranscriptItem[]>([])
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

  let current: Call | null = null
  const inCall = computed(() => !['idle', 'ended', 'failed'].includes(state.value))
  const canInteract = computed(() => wsReady.value && state.value === 'ready')
  const prompt = computed(() => buildCallPrompt(form.persona, form.knowledgeTitle, form.knowledgeUri, form.knowledgeText))
  const invalidImage = computed(() => imageIssue(form.imageUri))
  const startIssue = computed(() => {
    if (creating.value) return '上一次拨号仍在取消中，请稍候'
    if (form.contactId && contactMissing.value) return '请先解除关联或选择其他联系人'
    if (!options.providerConfigured()) return '请先完成通话服务配置'
    if (imageBusy.value) return '正在处理形象图片…'
    const image = form.imageUri.trim()
    if (!image) return '请选择形象图片或粘贴图片地址'
    if (invalidImage.value || imageInvalid.value) return invalidImage.value || '图片无法读取，请重新选择图片'
    if (!form.persona.trim()) return '请填写数字人的人设'
    if (prompt.value.issue) return prompt.value.issue
    if (isVoiceUnavailable(voiceOptions.value.find(voice => voice.id === form.voice))) return '当前音色不可用，请更换音色'
    return ''
  })
  const canStart = computed(() => !inCall.value && !startIssue.value)

  function resetStatus() {
    if (inCall.value || creating.value) return
    state.value = 'idle'
    if (!uncertainEnd) errorText.value = ''
  }

  const voiceOptions = ref<LiveVoiceOption[]>([{ id: 'Tina', name: 'Tina' }])
  const voiceCatalogError = ref('')
  const voiceLoading = ref(false)
  let catalogRequest = 0

  async function loadVoiceOptions(force = false) {
    if (!force && voiceLoading.value) return
    const request = ++catalogRequest
    voiceLoading.value = true
    voiceCatalogError.value = ''
    try {
      const catalog = await liveApi.listVoices()
      if (request !== catalogRequest) return
      if (catalog.voices?.length) voiceOptions.value = catalog.voices
      if (catalog.customVoiceSyncSucceeded === false && options.providerConfigured()) {
        voiceCatalogError.value = '未能同步上游音色，当前仅显示官方和本地音色。请检查密钥或网络后刷新。'
      }
    } catch {
      if (request === catalogRequest) voiceCatalogError.value = '音色目录加载失败，已保留现有列表。请稍后刷新。'
    } finally {
      if (request === catalogRequest) voiceLoading.value = false
    }
  }

  async function cloneVoice(input: Parameters<typeof liveApi.cloneVoice>[0]) {
    const id = input.voice.trim()
    try {
      const result = await liveApi.cloneVoice(input)
      // 先采用克隆接口返回的状态。目录刷新成功后再以目录为准。
      const option = { id, name: id, source: 'custom', state: result.activationState || 'unknown' }
      voiceOptions.value = [option, ...voiceOptions.value.filter(item => item.id !== id)]
      await loadVoiceOptions(true)
    } catch (error) {
      void loadVoiceOptions(true)
      throw error
    }
  }

  function pushTranscript(role: LiveTranscriptItem['role'], text: string) {
    const item = { id: safeId('tr'), role, text, at: Date.now() }
    const active = session.value
    if (role !== 'system' && active) {
      if (active.contactId) options.onUnconfirmed(active, item)
      else if (active.transcriptStorage === 'local') options.onLocalTranscript(active.sessionId, item, transcripts.value.length)
    }
    transcripts.value.push(item)
  }

  function receiveDialogue(call: Call, frame: any) {
    const dialogue = readDialogue(frame)
    const active = session.value
    if (!dialogue || !active) return
    const { role, content } = dialogue
    if (active.transcriptStorage !== 'bridge') {
      const msgId = frame.payload.msg_id
      if (role === 'user' && msgId && call.messages.has(msgId)) return
      const eventId = frame.payload.event_id ?? frame.event_id
      if (typeof eventId === 'string' && eventId) {
        const key = role + ':' + eventId
        if (call.messages.has(key)) return
        call.messages.add(key)
      }
      pushTranscript(role, content)
      return
    }
    const receipt = frame.receipt
    const valid = validTranscriptId(active.sessionId, role, receipt?.id)
    const id = valid ? receipt.id : `${active.sessionId}:${role === 'user' ? 'r' : 'a'}:${safeId('tr')}`
    if (frame.type === 'dhl.text' && call.pendingText?.msgId === frame.payload.msg_id) {
      call.pendingText?.complete(true)
    }
    if (call.messages.has(id)) return
    call.messages.add(id)
    const at = valid && Number.isSafeInteger(receipt.at) ? receipt.at : Date.now()
    const item = { id, role, text: content, at }
    if (!valid || receipt.saved !== true) options.onUnconfirmed(active, item)
    transcripts.value.push(item)
  }

  async function createForCall(call: Call, input: LiveCreateSessionInput) {
    creating.value = true
    try {
      const created = await liveApi.createSession(input)
      if (current === call) return created
      // 创建请求抵达上游后不能直接丢弃响应。等返回 ID 后只结束这次被取消的通话。
      const result = await withTimeout(liveApi.hangup(created.sessionId, 'user_end'), 8000, '等待取消超时')
      if (!['ended', 'closed', 'failed', 'cancelled'].includes(result.status)) {
        uncertainEnd = true
        errorText.value = '上游尚未确认取消，请在「历史」中同步状态。'
      }
    } catch (error) {
      if (current === call) throw error
      uncertainEnd = true
      errorText.value = '无法确认上一次拨号的取消结果，请先核对通话记录。'
    } finally {
      creating.value = false
      if (current !== call) options.onSessionsChanged()
    }
  }

  async function checkConnection() {
    const call = current
    const id = session.value?.sessionId
    if (!call || !id || !rtcReady.value || call.checkingHeartbeat) return
    call.checkingHeartbeat = true
    try {
      const result = await liveApi.heartbeat(id, (navigator as any).connection?.effectiveType || '')
      if (current !== call) return
      connectionLost.value = false
      if (result.alive === false) {
        pushTranscript('system', '此通话已停止，正在同步上游记录。')
        void finish('remote_end')
      }
    } catch {
      if (current === call) connectionLost.value = true
    } finally {
      call.checkingHeartbeat = false
    }
  }

  // 入会和控制链确认的顺序不固定。数字人仍在准备时不启动首帧倒计时。
  function updateReadyState(call: Call) {
    if (current !== call || !rtcReady.value) return
    state.value = call.controlReady ? 'ready' : 'waiting_ready'
    if (!call.controlReady || !call.remoteVideo) return
    call.stopFrameWatch = watchFirstFrame(call.remoteVideo, () => {
      if (current === call) void finish('no_video', '接通后 15 秒仍未收到数字人画面，已停止通话。请检查网络后重试。')
    })
  }

  async function start(remoteVideo?: HTMLVideoElement | null, localVideo?: HTMLVideoElement | null) {
    if (!canStart.value) return
    const input = { ...form, contactId: form.contactId || undefined }
    if (input.callMode === 'video' && (!remoteVideo || !localVideo)) {
      errorText.value = '视频播放器尚未就绪，请刷新页面后重试。'
      return
    }
    const call: Call = {
      rtc: createAliRtcAdapter(message => {
        if (current === call) pushTranscript('system', message)
      }),
      controlReady: false,
      remoteVideo: input.callMode === 'video' ? remoteVideo : undefined,
      deviceTimers: {},
      messages: new Set(),
      seq: 1,
    }
    current = call
    uncertainEnd = false
    session.value = null
    transcripts.value = []
    errorText.value = ''
    micEnabled.value = true
    cameraEnabled.value = input.callMode === 'video'
    state.value = 'preparing'
    try {
      await withTimeout(call.rtc.prepare(input.callMode), 15_000, '音视频环境检查超时，请检查网络后重试')
      if (current !== call) return
      state.value = 'creating'
      const created = await createForCall(call, input)
      if (!created || current !== call) return
      session.value = input.enableTranscription && !input.contactId && !created.contactId
        ? { ...created, transcriptStorage: 'local' }
        : created
      options.onSessionsChanged()
      state.value = 'connecting_signal'
      call.signal = connectLiveSignal(created.sessionId, {
        onMessage(raw) {
          if (current === call || (state.value === 'ending' && session.value?.sessionId === created.sessionId)) {
            handleSignal(call, raw)
          }
        },
        onClose() {
          if (current === call) void finish('signal_closed', '信令连接已断开，请检查网络后重新拨打')
        },
      }, created.transcriptStorage === 'bridge')
      await withTimeout(call.signal.ready, 15_000, '信令连接超时，请检查网络后重试')
      if (current !== call) return
      if (!call.signal.open) throw new Error('信令连接已关闭')
      wsReady.value = true
      state.value = 'joining_rtc'
      call.readyTimeout = window.setTimeout(() => {
        if (current === call && !call.controlReady) void finish('ready_timeout', '数字人等待超时，已停止连接，请稍后重试')
      }, 60_000)
      sendInit(call)
      if (current !== call) return
      await withTimeout(
        call.rtc.join(rtcFromSession(created), input.callMode, remoteVideo, localVideo),
        10_000, '音视频接入超时，请检查设备权限和网络',
      )
      if (current !== call) return
      rtcReady.value = true
      updateReadyState(call)
      call.heartbeat = window.setInterval(checkConnection, 25_000)
      window.addEventListener('online', checkConnection)
    } catch (error) {
      if (current === call) await finish('client_start_failed', describeRtcError(error, '启动实时数字人失败'))
    }
  }

  function handleSignal(call: Call, raw: string) {
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return
    }
    // 挂断请求期间仍可能到达最后一条字幕，仅接收正文，不再让迟到的 ACK 改变通话状态。
    if (current !== call) {
      receiveDialogue(call, data)
      return
    }
    if (data?.type === 6) {
      const reason = data.payload?.hangup?.hangup_reason
      pushTranscript('system', reason ? `对方已挂断（${reason}）` : '对方已挂断')
      void finish('remote_end')
      return
    }
    const ack = data?.payload?.conn_init_ack
    if (ack) {
      if (call.controlReady) return
      if (ack.success) {
        window.clearTimeout(call.initRetry)
        window.clearTimeout(call.readyTimeout)
        call.controlReady = true
        updateReadyState(call)
      } else if (ack.error_code === 'NOT_READY') {
        if (call.initRetry == null) {
          call.initRetry = window.setTimeout(() => {
            call.initRetry = undefined
            if (current === call && !call.controlReady) sendInit(call)
          }, 2500)
        }
      } else {
        void finish('client_start_failed', ack.error_msg || ack.error_code || '数字人连接失败')
      }
      return
    }
    receiveDialogue(call, data)
  }

  function send(call: Call, type: number, payload: unknown) {
    if (current !== call || !call.signal?.open) throw new Error('信令连接未就绪')
    call.signal.send(JSON.stringify({ type, live_id: session.value?.liveId, seq_id: call.seq++, payload }))
  }

  function sendInit(call: Call) {
    try {
      send(call, 1, { conn_init: { version: 1 } })
    } catch (error) {
      void finish('client_start_failed', describeRtcError(error, '无法连接数字人'))
    }
  }

  async function sendText(content: string) {
    const text = content.trim()
    const call = current
    if (!text || !call || !canInteract.value || call.pendingText) return false
    const msgId = safeId('msg')
    try {
      send(call, 99, { text_msg: { msg_id: msgId, content: text, timestamp: Date.now() } })
      if (session.value?.transcriptStorage !== 'bridge') {
        call.messages.add(msgId)
        pushTranscript('user', text)
        return true
      }
      sendingText.value = true
      return new Promise<boolean>(resolve => {
        const timer = window.setTimeout(() => {
          if (current === call) errorText.value = '未收到文字确认，已保留输入。请核对记录后再发送。'
          call.pendingText?.complete(false)
        }, 8000)
        call.pendingText = {
          msgId,
          complete(received) {
            window.clearTimeout(timer)
            call.pendingText = undefined
            sendingText.value = false
            resolve(received)
          },
        }
      })
    } catch (error) {
      errorText.value = describeRtcError(error, '发送失败，请重试')
      return false
    }
  }

  function interrupt() {
    if (!current || !canInteract.value) return
    try {
      send(current, 7, {})
      pushTranscript('system', '已发送打断')
    } catch (error) {
      errorText.value = describeRtcError(error, '打断失败，请重试')
    }
  }

  async function finish(reason: string, failure = '') {
    const call = current
    if (!call) return
    // 先撤销本轮回调资格。挂断请求本身也可能收到 type 6 或 close。
    current = null
    state.value = 'ending'
    connectionLost.value = false
    window.removeEventListener('online', checkConnection)
    wsReady.value = rtcReady.value = false
    micBusy.value = cameraBusy.value = false
    window.clearInterval(call.heartbeat)
    window.clearTimeout(call.initRetry)
    window.clearTimeout(call.readyTimeout)
    call.stopFrameWatch?.()
    window.clearTimeout(call.deviceTimers.mic)
    window.clearTimeout(call.deviceTimers.camera)
    const ended = session.value
    const leaving = call.rtc.leave().catch(() => undefined)
    errorText.value = failure
    try {
      if (ended) {
        // Web 与桌面版均由服务端发送挂断帧，保留信令桥直到请求发出。
        const sync = reason === 'remote_end'
          ? liveApi.getSession(ended.sessionId, true)
          : liveApi.hangup(ended.sessionId, reason)
        const updated = await withTimeout(sync, 8000, '等待上游同步超时')
        session.value = { ...updated, transcriptStorage: ended.transcriptStorage }
        if (session.value.syncSucceeded === false || !['ended', 'closed', 'failed', 'cancelled'].includes(session.value.status)) {
          pushTranscript('system', '上游尚未确认结束，请在「历史」中同步通话状态。')
        }
      }
    } catch {
      uncertainEnd = true
      errorText.value = [failure, '未能确认上游状态，请在「历史」中同步查看。'].filter(Boolean).join(' ')
    } finally {
      call.pendingText?.complete(false)
      call.signal?.close()
      await leaving
      state.value = failure ? 'failed' : 'ended'
      if (ended) {
        options.onCallEnded(ended)
        options.onSessionsChanged()
      }
    }
  }

  async function toggleDevice(device: 'mic' | 'camera') {
    const call = current
    const busy = device === 'mic' ? micBusy : cameraBusy
    const enabled = device === 'mic' ? micEnabled : cameraEnabled
    if (!call || !rtcReady.value || busy.value || (device === 'camera' && !call.remoteVideo)) return
    busy.value = true
    const next = !enabled.value
    const label = device === 'mic' ? '麦克风' : '摄像头'
    // SDK 操作无法取消。超时只提示，收到实际结果前继续锁住该按钮，挂断始终可用。
    call.deviceTimers[device] = window.setTimeout(() => {
      if (current === call) {
        errorText.value = `${label}切换仍未完成，请检查授权提示。如需立即停止使用设备，请挂断通话。`
      }
    }, 8000)
    try {
      if (device === 'mic') await call.rtc.setMicEnabled(next)
      else await call.rtc.setCameraEnabled(next)
      if (current === call) {
        enabled.value = next
        if (errorText.value.startsWith(label)) errorText.value = ''
      }
    } catch (error) {
      if (current === call) errorText.value = describeRtcError(error, '设备切换失败，请检查权限和设备占用情况')
    } finally {
      if (current === call) {
        window.clearTimeout(call.deviceTimers[device])
        delete call.deviceTimers[device]
        busy.value = false
      }
    }
  }

  const hangup = () => finish('user_end')
  function disconnect() {
    const signal = current?.signal
    void finish('client_disconnected')
    // 不能等待网络请求才能释放页面。信令桥能在连接关闭时独立完成收尾。
    signal?.close()
  }
  onMounted(() => window.addEventListener('pagehide', disconnect))
  onBeforeUnmount(() => {
    window.removeEventListener('pagehide', disconnect)
    disconnect()
  })

  return {
    form, state, errorText, session, wsReady, rtcReady, micEnabled, cameraEnabled, micBusy, cameraBusy, connectionLost,
    imageBusy, imageInvalid, imagePreview, contactMissing, prompt,
    transcripts, voiceOptions, voiceCatalogError, voiceLoading, canStart, startIssue, canInteract, inCall, sendingText,
    loadVoiceOptions, cloneVoice, start, sendText, interrupt, hangup, toggleDevice, resetStatus,
  }
}

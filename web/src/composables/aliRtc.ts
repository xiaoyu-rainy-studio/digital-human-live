import type { LiveCallMode, LiveRtcInfo, LiveSession } from '../types'

export interface RuntimeRtcAdapter {
  prepare(callMode: LiveCallMode): Promise<void>
  join(rtc: LiveRtcInfo, callMode: LiveCallMode, remoteVideo?: HTMLVideoElement | null, localVideo?: HTMLVideoElement | null): Promise<void>
  leave(): Promise<void>
  setMicEnabled(enabled: boolean): Promise<void>
  setCameraEnabled(enabled: boolean): Promise<void>
}

const DEFAULT_ALIRTC_SDK_URL = 'https://g.alicdn.com/apsara-media-box/imp-web-rtc/7.1.9/aliyun-rtc-sdk.js'
const DEFAULT_ALIRTC_GSLB = ['https://rgslb.rtc.aliyuncs.com']

export function rtcFromSession(session: LiveSession): LiveRtcInfo {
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
  if (window.digitalHumanDesktop) return true
  const host = window.location.hostname
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return true
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true
  return false
}

export function describeRtcError(error: any, fallback = '实时音视频调用失败') {
  const raw = error?.message || error?.msg || error?.errorMsg || error?.reason || error?.error
  const code = error?.code ?? error?.errCode ?? error?.error_code
  const parts = [raw || fallback]
  if (code !== undefined && code !== null && code !== '') parts.push(`code=${code}`)
  return parts.join(' ')
}

type DeviceName = 'microphone' | 'camera'

function deviceError(device: DeviceName, error: any) {
  const label = device === 'camera' ? '摄像头' : '麦克风'
  const alternative = device === 'camera' ? '也可以改用语音通话。' : ''
  const detail = typeof error === 'string' ? error : describeRtcError(error, '')
  const reason = `${error?.name || ''} ${detail}`
  if (/NotAllowedError|PermissionDeniedError|Permission denied|Permission blocked|权限被拒绝/i.test(reason)) {
    const settings = window.digitalHumanDesktop ? 'Windows 隐私设置' : '浏览器的网站权限和系统隐私设置'
    return `${label}访问被拒绝，请在${settings}中允许使用${label}后重试。${alternative}`
  }
  if (/NotFoundError|DevicesNotFoundError|OverconstrainedError|device not found/i.test(reason)) {
    return `${label}不可用，请检查设备是否已连接并启用。${alternative}`
  }
  if (/NotReadableError|TrackStartError|could not start (audio|video) source|device (is )?(busy|in use)/i.test(reason)) {
    return `${label}无法启动，请关闭可能占用它的应用或其他通话窗口后重试。${alternative}`
  }
  return `${label}操作失败，请检查设备和权限。${detail}`
}

async function checkPermission(device: DeviceName) {
  let permission: PermissionStatus
  try {
    permission = await navigator.permissions.query({ name: device as PermissionName })
  } catch {
    // 部分浏览器不支持查询媒体权限，保留 SDK 在实际接入时请求授权的流程。
    return
  }
  if (permission.state === 'denied') throw new Error(deviceError(device, 'NotAllowedError'))
}

/** 只检查首帧是否到达，不依赖画面亮度、Canvas 读回或浏览器的帧统计接口。 */
export function watchFirstFrame(video: HTMLVideoElement, onTimeout: () => void) {
  const received = () => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0
  if (received()) return
  const timer = window.setTimeout(() => {
    stop()
    if (!received()) onTimeout()
  }, 15_000)
  function check() {
    if (received()) stop()
  }
  function stop() {
    window.clearTimeout(timer)
    video.removeEventListener('loadeddata', check)
    video.removeEventListener('playing', check)
  }
  video.addEventListener('loadeddata', check)
  video.addEventListener('playing', check)
  return stop
}

function sdkConstructor() {
  const win = window as any
  return win.AliRtcEngine || win.AliRTC || win.AliRtc
}

let sdkLoading: Promise<void> | undefined

async function loadAliRtcSdk() {
  if (sdkConstructor()) return
  if (sdkLoading) return sdkLoading
  sdkLoading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    const timer = window.setTimeout(() => finish('音视频组件加载超时，请检查网络后重试'), 12_000)
    function finish(message?: string) {
      window.clearTimeout(timer)
      script.onload = script.onerror = null
      if (message) {
        script.remove()
        reject(new Error(message))
      } else {
        resolve()
      }
    }
    script.src = (import.meta.env.VITE_ALIRTC_SDK_URL as string | undefined)?.trim() || DEFAULT_ALIRTC_SDK_URL
    script.async = true
    script.onload = () => finish(sdkConstructor() ? undefined : '无法识别 AliRTC SDK，请检查组件地址')
    script.onerror = () => finish('音视频组件加载失败，请检查网络后重试')
    document.head.appendChild(script)
  }).finally(() => { sdkLoading = undefined })
  return sdkLoading
}

// 某些版本的 getInstance() 会返回同一个对象。旧通话的异步回调不能操作下一通电话。
const clientOwners = new WeakMap<object, symbol>()

export function createAliRtcAdapter(onDiagnostic: (message: string) => void): RuntimeRtcAdapter {
  const owner = Symbol()
  const cleanups: Array<() => void> = []
  let client: any
  let closed = false
  let joinStarted = false

  function ownsClient() {
    return clientOwners.get(client) === owner
  }

  function checkActive() {
    if (closed || (client && !ownsClient())) throw new Error('通话已取消')
  }

  function report(message: string, failed = false) {
    if (closed || !ownsClient()) return
    if (failed) onDiagnostic(message)
    else console.debug('[live]', message)
  }

  async function leaveChannel() {
    if (!joinStarted || !ownsClient()) return
    let timer: number | undefined
    try {
      await Promise.race([
        client.leaveChannel(),
        new Promise<void>(resolve => { timer = window.setTimeout(resolve, 3000) }),
      ])
    } catch {
      // 入会尚未完成时 SDK 可能拒绝退出，晚到的入会结果会再次触发退出。
    } finally {
      window.clearTimeout(timer)
    }
  }

  async function callRtc(methodName: string, ...args: unknown[]) {
    checkActive()
    const method = client?.[methodName]
    if (typeof method !== 'function') throw new Error(`AliRTC SDK 缺少 ${methodName} 方法`)
    let result
    try {
      result = await method.apply(client, args)
      if (result === false || (methodName.endsWith('ViewConfig') && typeof result === 'number' && result !== 0)) {
        throw new Error(`${methodName} 返回失败：${String(result)}`)
      }
    } catch (error) {
      if (methodName === 'publishLocalAudioStream') throw new Error(deviceError('microphone', error))
      if (methodName === 'publishLocalVideoStream') throw new Error(deviceError('camera', error))
      throw new Error(describeRtcError(error, `AliRTC ${methodName} 调用失败`))
    }
    // 超时或挂断不会取消 SDK 的 Promise，尤其是仍在等待用户授权的媒体发布。
    if (closed && (methodName === 'joinChannel' || (methodName.startsWith('publishLocal') && args[0]))) {
      void leaveChannel()
    }
    checkActive()
    return result
  }

  function watchVideo(video: HTMLVideoElement, local: boolean) {
    const label = local ? '本机预览' : '数字人画面'
    const onPlaying = () => report(`${label}开始播放 ${video.videoWidth}×${video.videoHeight}`)
    const onError = () => report(`${label}播放失败：${video.error?.message || '未知媒体错误'}`, true)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('error', onError)
    cleanups.push(() => {
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('error', onError)
      if (!ownsClient()) return
      if (local && video.srcObject instanceof MediaStream) {
        video.srcObject.getTracks().forEach(track => track.stop())
      }
      video.srcObject = null
    })
  }

  function listen(event: string, listener: (...args: any[]) => void) {
    if (typeof client.on !== 'function') return
    const handler = (...args: any[]) => {
      if (!closed && ownsClient()) listener(...args)
    }
    client.on(event, handler)
    cleanups.push(() => {
      if (typeof client.off === 'function') client.off(event, handler)
      else client.removeListener?.(event, handler)
    })
  }

  function watchRemoteVideo(video: HTMLVideoElement) {
    watchVideo(video, false)
    function subscribe(streamType: 1 | 2) {
      return (userId: string, _oldState: unknown, newState: unknown) => {
        if (streamType === 1) report(`数字人视频订阅状态：${String(newState)}`)
        if (!userId || (Number(newState) !== 3 && newState !== 'subscribed')) return
        video.autoplay = true
        video.playsInline = true
        video.muted = true
        void callRtc('setRemoteViewConfig', video, userId, streamType)
          .then(() => report(`数字人视频已绑定（流类型 ${streamType}）`))
          .catch(error => report(describeRtcError(error, '数字人视频绑定失败'), true))
      }
    }
    listen('videoSubscribeStateChanged', subscribe(1))
    listen('screenShareSubscribeStateChanged', subscribe(2))
    listen('remoteUserOffLineNotify', (userId: string) => {
      if (userId) void callRtc('setRemoteViewConfig', null, userId, 1).catch(() => undefined)
    })
  }

  return {
    async prepare(callMode) {
      if (!window.isSecureContext) throw new Error('请通过 HTTPS 或 localhost 打开页面后再发起通话')
      if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
        throw new Error('当前环境无法使用麦克风，请换用支持媒体采集的浏览器')
      }
      await checkPermission('microphone')
      if (callMode === 'video') await checkPermission('camera')
      checkActive()
      await loadAliRtcSdk()
      checkActive()
      const Ctor = sdkConstructor()
      if (typeof Ctor.getInstance === 'function') client = Ctor.getInstance()
      else if (typeof Ctor.createClient === 'function') client = Ctor.createClient()
      else client = new Ctor()
      clientOwners.set(client, owner)

      const required = ['joinChannel', 'leaveChannel', 'publishLocalAudioStream']
      if (callMode === 'video') required.push('publishLocalVideoStream', 'setLocalViewConfig', 'setRemoteViewConfig')
      for (const method of required) {
        if (typeof client[method] !== 'function') throw new Error(`AliRTC SDK 缺少 ${method} 方法`)
      }
      if (typeof client.setAudioOnlyMode === 'function') {
        await client.setAudioOnlyMode(callMode === 'audio')
        checkActive()
      }
      const checker = typeof client.isSupport === 'function' ? client.isSupport : client.isSupported
      if (typeof checker === 'function') {
        const support = await checker.call(client, { isDebug: isLocalDebugHost(), isReceiveOnly: false, customPlay: false })
        checkActive()
        if (support === false || support?.support === false || support?.isSupported === false) {
          throw new Error(support?.message || '当前浏览器不支持实时音视频通话，请更换浏览器')
        }
      }
    },

    async join(rtc, callMode, remoteVideo, localVideo) {
      checkActive()
      const token = rtc.token
      const userId = rtc.user_id || rtc.userId
      if (!token || !userId) throw new Error('RTC 入会信息不完整')
      if (typeof client.setChannelProfile === 'function') await callRtc('setChannelProfile', 'interactive_live')
      if (typeof client.setClientRole === 'function') await callRtc('setClientRole', 'interactive')
      if (typeof client.setDefaultSubscribeAllRemoteAudioStreams === 'function') {
        await callRtc('setDefaultSubscribeAllRemoteAudioStreams', true)
      }
      if (typeof client.setDefaultSubscribeAllRemoteVideoStreams === 'function') {
        await callRtc('setDefaultSubscribeAllRemoteVideoStreams', true)
      }
      checkActive()
      listen('remoteUserOnLineNotify', () => report('RTC 远端用户已入会'))
      if (callMode === 'video') {
        if (remoteVideo) watchRemoteVideo(remoteVideo)
        if (localVideo) watchVideo(localVideo, true)
      }

      joinStarted = true
      try {
        await callRtc('joinChannel', token, userId)
      } catch (error) {
        checkActive()
        const authInfo = buildLegacyAliRtcAuthInfo(rtc)
        if (!authInfo.appid || !authInfo.channel || !authInfo.userid || !authInfo.nonce || !authInfo.token) throw error
        await callRtc('joinChannel', authInfo, userId)
      }
      report('RTC 已入会')
      await callRtc('publishLocalAudioStream', true)
      if (callMode === 'video') {
        if (localVideo) {
          await callRtc('setLocalViewConfig', localVideo, 1)
          report('本机预览已绑定')
        }
        await callRtc('publishLocalVideoStream', true)
        report('摄像头视频已发布')
      }
    },

    async leave() {
      if (closed) return
      closed = true
      for (const remove of cleanups.splice(0)) {
        try { remove() } catch { /* 单项清理失败不应阻止离开频道 */ }
      }
      await leaveChannel()
    },

    async setMicEnabled(enabled) {
      await callRtc('publishLocalAudioStream', enabled)
    },
    async setCameraEnabled(enabled) {
      await callRtc('publishLocalVideoStream', enabled)
    },
  }
}

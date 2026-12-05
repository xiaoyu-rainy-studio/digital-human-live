import type { DesktopAction, DesktopSignalEvent } from '../../shared/desktop'
import { getBootstrap, loadConfig } from './config'
import { ContactService } from './contact-service'
import { DEFAULT_USER, openDatabase, type DB } from './db'
import { LiveService, isTerminalStatus } from './live-service'
import { SessionCleanup } from './cleanup'
import { SignalBridge } from './signal-bridge'
import { SignalTicketStore } from './ticket-store'

const MAX_AUDIO_BYTES = 30 * 1024 * 1024
const MAX_SIGNAL_BYTES = 4 * 1024 * 1024

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('无效的 ID')
  return value
}

function inputBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 4 * 1024 * 1024) {
    throw new Error('无效的请求内容')
  }
  return value as Record<string, unknown>
}

function limit(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}

export function createDesktopBackend(environment: NodeJS.ProcessEnv, createDatabase: (file: string) => DB) {
  const config = loadConfig({ ...environment, ACCESS_TOKEN: '' })
  const db = openDatabase(createDatabase)
  const live = new LiveService(db, new SignalTicketStore(db))
  const contacts = new ContactService(db)
  const signal = new SignalBridge(null, live)
  const cleanup = new SessionCleanup(db, live)
  cleanup.start()

  const uploadEndpoint = environment.DHL_AUDIO_UPLOAD_URL?.trim()
    || (config.publicBaseUrl && `${config.publicBaseUrl}/api/upload/audio`)
  const uploadToken = environment.DHL_AUDIO_UPLOAD_TOKEN?.trim()
  const user = DEFAULT_USER
  let active: { id: string; sessionId: string; send(payload: string): void; close(): void } | undefined

  async function uploadAudio(data: unknown, mediaType: unknown) {
    if (!uploadEndpoint) throw new Error('请在桌面配置中填写参考音频上传服务地址')
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > MAX_AUDIO_BYTES) {
      throw new Error('参考音频为空或大于 30 MB')
    }
    const type = typeof mediaType === 'string' && /^audio\/[\w.+-]+$/i.test(mediaType) ? mediaType : 'application/octet-stream'
    const headers: Record<string, string> = { 'Content-Type': type }
    if (uploadToken) headers.Authorization = `Bearer ${uploadToken}`
    const response = await fetch(uploadEndpoint, {
      method: 'POST', headers, body: data, redirect: 'error', signal: AbortSignal.timeout(60_000),
    })
    const upload = await response.json().catch(() => null) as { success?: unknown; data?: { url?: unknown } } | null
    const url = upload?.data?.url
    if (!response.ok || !upload?.success || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('参考音频上传失败，请检查服务地址与口令')
    }
    return { url }
  }

  const actions: Record<DesktopAction, (...args: unknown[]) => unknown> = {
    bootstrap: () => ({ ...getBootstrap(config), cloneEnabled: Boolean(uploadEndpoint) }),
    createSession: (body: unknown) => live.createSession(user, inputBody(body)),
    getSession: (id: unknown, sync: unknown) => live.getSession(user, identifier(id), sync === true),
    listSessions: (count: unknown) => live.listSessions(user, limit(count, 20)),
    heartbeat: (id: unknown, networkType: unknown) => live.heartbeat(user, identifier(id), typeof networkType === 'string' ? networkType : ''),
    hangup: (id: unknown, reason: unknown) => {
      const sessionId = identifier(id)
      const why = typeof reason === 'string' ? reason.slice(0, 128) : 'user_end'
      signal.sendHangup(sessionId, why)
      return live.hangup(user, sessionId, why)
    },
    listVoices: () => live.listVoices(user),
    uploadAudio,
    cloneVoice: (body: unknown) => live.cloneVoice(user, inputBody(body)),
    listContacts: () => contacts.listContacts(user),
    getContact: (id: unknown) => contacts.requireContact(user, identifier(id)),
    createContact: (body: unknown) => contacts.createContact(user, inputBody(body)),
    updateContact: (id: unknown, body: unknown) => contacts.updateContact(user, identifier(id), inputBody(body)),
    deleteContact: (id: unknown) => contacts.deleteContact(user, identifier(id)),
    listMessages: (id: unknown, count: unknown) => contacts.listMessages(user, identifier(id), limit(count, 60)),
    sendMessage: (id: unknown, content: unknown) => contacts.sendMessage(user, identifier(id), { content }),
    appendCallHistory: (id: unknown, body: unknown) => contacts.appendCallHistory(user, identifier(id), inputBody(body)),
  }

  return {
    invoke(action: unknown, args: unknown) {
      if (typeof action !== 'string' || !Object.hasOwn(actions, action) || !Array.isArray(args) || args.length > 3) {
        throw new Error('无效的桌面操作')
      }
      return actions[action as DesktopAction](...args)
    },
    openSignal(id: unknown, sessionId: unknown, emit: (event: DesktopSignalEvent) => void) {
      const connectionId = identifier(id)
      const session = live.requireSession(user, identifier(sessionId))
      if (!session.liveId || isTerminalStatus(session.status)) throw new Error('实时会话已关闭')
      active?.close()
      let onMessage: (payload: string) => void
      let onClose: () => void
      const connection = {
        id: connectionId,
        sessionId: session.sessionId,
        send: (payload: string) => onMessage?.(payload),
        close() {
          if (active !== connection) return
          active = undefined
          onClose?.()
        },
      }
      active = connection
      void signal.connect(session, {
        send: payload => { if (active === connection) emit({ id: connectionId, type: 'message', payload }) },
        close(code, reason) {
          if (active !== connection) return
          connection.close()
          emit({ id: connectionId, type: 'close', code, reason })
        },
        onMessage: listener => { onMessage = listener },
        onClose: listener => { onClose = listener },
      })
    },
    sendSignal(id: unknown, payload: unknown) {
      if (active && active.id === id && typeof payload === 'string' && Buffer.byteLength(payload) <= MAX_SIGNAL_BYTES) {
        active.send(payload)
      }
    },
    closeSignal(id: unknown) {
      if (active && active.id === id) active.close()
    },
    setViduApiKey(key: string) {
      config.upstream.apiKey = key
    },
    close() {
      cleanup.stop()
      if (!active) return
      signal.sendHangup(active.sessionId, 'user_end')
      active.close()
    },
  }
}

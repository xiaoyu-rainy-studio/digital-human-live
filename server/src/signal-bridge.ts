import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { isSignalClosed, isTerminalStatus, ValidationError, type LiveService, type SessionRecord } from './live-service'
import type { ContactService } from './contact-service'
import { createCallTranscript } from './call-transcript'
import { readDialogue } from '../../shared/transcript'

const UPSTREAM_CONNECT_ATTEMPTS = 3
const UPSTREAM_CONNECT_RETRY_DELAY_MS = 700

export function browserCloseCode(upstreamCode: number) {
  // 1006 is reported locally for an abnormal disconnect, but cannot be sent
  // in a WebSocket close frame. ws throws synchronously if it is forwarded.
  const validStandard = upstreamCode >= 1000 && upstreamCode <= 1014 && ![1004, 1005, 1006].includes(upstreamCode)
  const validApplication = upstreamCode >= 3000 && upstreamCode <= 4999
  return validStandard || validApplication ? upstreamCode : 1011
}

interface Bridge {
  sessionId: string
  userId: string
  contactId: string | null
  liveId: string
  upstream: WebSocket | null
  /** 上游尚未连上期间到达的客户端信令帧（顺序补发） */
  pending: string[]
  nextServerSeq: number
  pendingHangup?: string
  finished?: boolean
  transcript?: ReturnType<typeof createCallTranscript>
}

export interface SignalPeer {
  send(payload: string): void
  close(code: number, reason: string): void
  onMessage(listener: (payload: string) => void): void
  onClose(listener: () => void): void
}

/**
 * 浏览器 ↔ 上游 实时信令双向桥（移植自 ViduS1SignalWebSocketHandler）：
 * - 入口 /api/live/sessions/{sessionId}/signal?ticket=...（ticket 一次性，HTTP 换取）
 * - 服务端持 API Key 连上游 wss，浏览器不接触密钥
 * - 服务端可经 sendHangup 主动下发 type=5 挂断指令
 */
export class SignalBridge {
  private bridges = new Map<string, Bridge>()
  private hangingUp = new Set<string>()

  constructor(
    private wss: WebSocketServer | null,
    private service: LiveService,
    private contacts: ContactService,
  ) {
    wss?.on('connection', (client, request) => {
      void this.onConnection(client, request)
    })
  }

  /** 挂到 HTTP server 的 upgrade 事件上，只放行信令路径 */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const wss = this.wss
    if (!wss) return socket.destroy()
    wss.handleUpgrade(request, socket, head, client => {
      wss.emit('connection', client, request)
    })
  }

  static matchesPath(url: string | undefined) {
    if (!url) return false
    const pathname = (url.split('?')[0] || '')
    return /^\/api\/live\/sessions\/[^/]+\/signal$/.test(pathname)
  }

  private onConnection(client: WebSocket, request: IncomingMessage) {
    const url = new URL(request.url || '/', 'http://localhost')
    const sessionId = url.pathname.split('/')[4] || ''
    const ticket = url.searchParams.get('ticket')

    const signalTicket = this.service.consumeSignalTicket(ticket, sessionId)
    if (!signalTicket) {
      client.close(1003, 'invalid ticket')
      return
    }
    const session = this.service.requireSession(signalTicket.userId, sessionId)
    if (isSignalClosed(session.status)) {
      client.close(1000, 'session ended')
      return
    }
    client.on('error', error => {
      this.service.markSignalState(sessionId, signalTicket.userId, 'signal_error', error.message)
    })
    void this.connect(session, {
      send: payload => { if (client.readyState === WebSocket.OPEN) client.send(payload) },
      close: (code, reason) => client.close(code, reason),
      onMessage: listener => client.on('message', data => listener(data.toString())),
      onClose: listener => client.on('close', listener),
    }, url.searchParams.get('transcript') === 'bridge')
  }

  async connect(session: SessionRecord, peer: SignalPeer, archive = false) {
    const { sessionId, userId, liveId } = session
    const connId = `dhl-${sessionId}`
    const bridge: Bridge = {
      sessionId,
      userId,
      contactId: session.contactId,
      liveId,
      upstream: null,
      pending: [],
      nextServerSeq: 1000,
      // 旧客户端仍在挂断时上传整段转写，只有显式启用的连接才逐条保存。
      transcript: archive ? createCallTranscript(this.contacts, session) : undefined,
    }
    this.bridges.set(sessionId, bridge)
    let disconnected = false
    const forget = () => {
      if (this.bridges.get(sessionId) === bridge) this.bridges.delete(sessionId)
    }

    const forward = (upstream: WebSocket, payload: string) => {
      const frame = parseFrame(payload)
      this.service.recordEvent(sessionId, userId, 'client', 'signal', logFrame(frame, payload))
      upstream.send(payload)
      const receipt = bridge.transcript?.outgoing(frame)
      if (receipt) peer.send(receipt)
      if (frame?.type === 5) {
        bridge.finished = true
        bridge.transcript?.finish()
      }
    }
    peer.onMessage(payload => {
      if (bridge.finished || bridge.pendingHangup || this.bridges.get(sessionId) !== bridge) return
      if (bridge.upstream && bridge.upstream.readyState === WebSocket.OPEN) {
        forward(bridge.upstream, payload)
        return
      }
      // 上游还在连接中：缓冲（conn_init 往往是连上后立刻发出的第一帧）
      if (bridge.pending.length >= 200) {
        peer.close(1011, 'upstream not ready')
        return
      }
      bridge.pending.push(payload)
    })
    peer.onClose(() => {
      disconnected = true
      bridge.transcript?.finish()
      // 刷新、关闭页面或 HTTP 挂断请求丢失时，趁信令桥还在，补发一次挂断。
      if (this.bridges.get(sessionId) === bridge && !bridge.finished && !bridge.pendingHangup) {
        void this.hangup(userId, sessionId, 'client_disconnected').catch(() => undefined)
      }
      if (bridge.upstream) forget()
      if (bridge.upstream?.readyState === WebSocket.OPEN) {
        bridge.upstream.close(1000, 'client closed')
      }
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_closed', {})
    })

    try {
      const upstream = await this.connectUpstream(this.service.buildUpstreamWsUrl(liveId, connId),
        () => this.bridges.get(sessionId) !== bridge || (disconnected && !bridge.pendingHangup))
      if (this.bridges.get(sessionId) !== bridge) {
        upstream.close(1000, 'client closed')
        return
      }
      bridge.upstream = upstream

      upstream.on('message', data => {
        const payload = data.toString()
        const frame = parseFrame(payload)
        if (frame?.type === 6) {
          if (!bridge.finished) {
            try {
              this.service.beginHangup(userId, sessionId, 'remote_end')
            } catch {
              console.warn(`[live] 无法更新挂断状态，sessionId=${sessionId}`)
            }
          }
          bridge.finished = true
          bridge.transcript?.finish()
        }
        peer.send(bridge.transcript?.incoming(frame, payload) ?? payload)
        this.service.recordEvent(sessionId, bridge.userId, 'upstream', 'signal', logFrame(frame, payload))
      })
      upstream.on('close', (code, reason) => {
        bridge.transcript?.finish()
        this.service.recordEvent(sessionId, bridge.userId, 'upstream', 'signal_upstream_closed', {
          code,
          reason: reason ? reason.toString() : '',
        })
        forget()
        peer.close(browserCloseCode(code), 'upstream closed')
      })
      upstream.on('error', error => {
        this.service.markSignalState(sessionId, bridge.userId, 'signal_error', error.message)
        this.service.recordEvent(sessionId, bridge.userId, 'upstream', 'signal_upstream_error', {
          message: error.message,
        })
      })

      if (bridge.pendingHangup) {
        // 连接期间已取消，不再补发入会或文字帧。
        this.sendHangup(sessionId, bridge.pendingHangup)
        upstream.close(1000, 'cancelled')
        await this.service.getSession(userId, sessionId, true)
        return
      }
      for (const payload of bridge.pending.splice(0)) {
        forward(upstream, payload)
        if (bridge.finished) break
      }
      this.service.markSignalState(sessionId, bridge.userId, 'signal_connected', null)
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_connected', { connId })
    } catch (error) {
      forget()
      if (bridge.pendingHangup) void this.service.getSession(userId, sessionId, true).catch(() => undefined)
      if (disconnected) return
      const message = error instanceof Error ? error.message : String(error)
      this.service.markSignalState(sessionId, bridge.userId, 'signal_error', message)
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_connect_failed', { connId, message })
      peer.close(1011, 'upstream connect failed')
    }
  }

  private async connectUpstream(url: string, cancelled: () => boolean, attempts = UPSTREAM_CONNECT_ATTEMPTS): Promise<WebSocket> {
    let lastError: unknown = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (cancelled()) break
      try {
        return await new Promise<WebSocket>((resolve, reject) => {
          const upstream = new WebSocket(url, {
            headers: this.service.upstreamAuthHeaders(),
            handshakeTimeout: 15_000,
            maxPayload: 4 * 1024 * 1024,
          })
          upstream.once('open', () => resolve(upstream))
          upstream.once('error', reject)
        })
      } catch (error) {
        lastError = error
        if (cancelled() || attempt >= attempts) break
        console.warn(
          `[live] 信令上游连接失败 (${attempt}/${attempts}): ${errorMessage(error)}，重试中`,
        )
        await new Promise(resolve => setTimeout(resolve, UPSTREAM_CONNECT_RETRY_DELAY_MS * attempt))
      }
    }
    throw new Error(`信令上游连接失败（尝试 ${attempts} 次）：${errorMessage(lastError)}`)
  }

  createSession(userId: string, body: Record<string, unknown>) {
    return this.service.createSession(userId, body, session => this.hangupDetached(session, 'client_start_failed'))
  }

  deleteContact(userId: string, contactId: string) {
    if (this.service.isStartingCall(userId, contactId)) throw new ValidationError('该联系人正在拨号，请先取消或挂断再删除')
    // 后台窗口的 HTTP 心跳可能暂停，信令仍能收到新转写。
    for (const bridge of this.bridges.values()) {
      if (bridge.userId === userId && bridge.contactId === contactId && !bridge.finished && !bridge.pendingHangup) {
        throw new ValidationError('该联系人正在通话，请先挂断再删除')
      }
    }
    return this.contacts.deleteContact(userId, contactId)
  }

  async hangup(userId: string, sessionId: string, reason: string, retry = false) {
    if (this.hangingUp.has(sessionId) || (retry && this.bridges.has(sessionId))) {
      return this.service.getSession(userId, sessionId, false)
    }
    this.hangingUp.add(sessionId)
    try {
      if (retry) {
        // 从历史重试前先核实上游，避免重复发送，也不接管其他窗口的活跃通话。
        const latest = await this.service.getSession(userId, sessionId, true)
        if (!latest.syncSucceeded || !latest.canRetryHangup || this.bridges.has(sessionId)) return latest
      }
      return await this.endSession(userId, sessionId, reason, retry)
    } finally {
      this.hangingUp.delete(sessionId)
    }
  }

  private async endSession(userId: string, sessionId: string, reason: string, retry: boolean) {
    const session = this.service.beginHangup(userId, sessionId, reason)
    if ((!retry && session.status === 'ending') || isTerminalStatus(session.status)) {
      return this.service.getSession(userId, sessionId, false)
    }
    const bridge = this.bridges.get(sessionId)
    if (bridge) {
      this.sendHangup(sessionId, reason)
      if (bridge.pendingHangup) return this.service.getSession(userId, sessionId, false)
    } else if (session.liveId) {
      await this.hangupDetached(session, reason)
    }
    return this.service.getSession(userId, sessionId, true)
  }

  // 尚无客户端信令桥时也能尝试挂断，包括上游已创建但本地未能写入的情况。
  private async hangupDetached(session: SessionRecord, reason: string) {
    const { sessionId, userId, liveId } = session
    try {
      const url = this.service.buildUpstreamWsUrl(liveId, `dhl-${sessionId}`)
      const socket = await this.connectUpstream(url, () => false, 1)
      try {
        return this.writeHangup({ ...session, upstream: socket, pending: [], nextServerSeq: 1000 }, reason)
      } finally {
        socket.close(1000, 'cancelled')
      }
    } catch (error) {
      this.service.recordEvent(sessionId, userId, 'system', 'hangup_connect_failed', { message: errorMessage(error) })
      return false
    }
  }

  /** 服务端主动挂断：向上游下发 type=5 信令 */
  sendHangup(sessionId: string, reason: string) {
    const bridge = this.bridges.get(sessionId)
    if (!bridge || bridge.finished) return false
    if (!bridge.upstream) {
      bridge.pendingHangup ??= reason || 'user_end'
      return false
    }
    return this.writeHangup(bridge, reason)
  }

  private writeHangup(bridge: Bridge, reason: string) {
    if (bridge.upstream?.readyState !== WebSocket.OPEN) return false
    const { sessionId } = bridge
    const normalizedReason = reason?.trim() || 'user_end'
    try {
      bridge.upstream.send(
        JSON.stringify({
          type: 5,
          live_id: bridge.liveId,
          // Match the browser's incrementing signal sequence. Timestamp-sized
          // seq_id values were not acknowledged in the video test.
          seq_id: bridge.nextServerSeq++,
          payload: { hangup: { hangup_reason: normalizedReason } },
        }),
      )
      bridge.finished = true
      bridge.transcript?.finish()
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'server_hangup_signal', {
        reason: normalizedReason,
      })
      return true
    } catch (error) {
      console.info(`[live] 服务端挂断信令发送失败 sessionId=${sessionId}: ${errorMessage(error)}`)
      return false
    }
  }
}

function parseFrame(payload: string) {
  try { return JSON.parse(payload) } catch { return undefined }
}

// 诊断事件只需记录文字帧的类型和长度。联系人删除后，日志中也不应残留一份对话正文。
function logFrame(frame: any, raw: string) {
  const content = frame?.payload?.text_msg?.content ?? readDialogue(frame)?.content
  return typeof content === 'string' ? { type: frame.type, characters: content.length } : raw
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? 'unknown')
}

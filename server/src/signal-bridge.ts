import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { LiveService } from './live-service'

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
  liveId: string
  upstream: WebSocket | null
  /** 上游尚未连上期间到达的客户端信令帧（顺序补发） */
  pending: string[]
  nextServerSeq: number
}

export interface SignalPeer {
  send(payload: string): void
  close(code: number, reason: string): void
  onMessage(listener: (payload: string) => void): void
  onClose(listener: () => void): void
}

interface SignalSession {
  sessionId: string
  userId: string
  liveId: string
}

/**
 * 浏览器 ↔ 上游 实时信令双向桥（移植自 ViduS1SignalWebSocketHandler）：
 * - 入口 /api/live/sessions/{sessionId}/signal?ticket=...（ticket 一次性，HTTP 换取）
 * - 服务端持 API Key 连上游 wss，浏览器不接触密钥
 * - 服务端可经 sendHangup 主动下发 type=5 挂断指令
 */
export class SignalBridge {
  private bridges = new Map<string, Bridge>()

  constructor(
    private wss: WebSocketServer | null,
    private service: LiveService,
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
    client.on('error', error => {
      this.service.markSignalState(sessionId, signalTicket.userId, 'signal_error', error.message)
    })
    void this.connect(signalTicket, {
      send: payload => { if (client.readyState === WebSocket.OPEN) client.send(payload) },
      close: (code, reason) => client.close(code, reason),
      onMessage: listener => client.on('message', data => listener(data.toString())),
      onClose: listener => client.on('close', listener),
    })
  }

  async connect(session: SignalSession, peer: SignalPeer) {
    const { sessionId, userId, liveId } = session
    const connId = `dhl-${sessionId}`
    const bridge: Bridge = {
      sessionId,
      userId,
      liveId,
      upstream: null,
      pending: [],
      nextServerSeq: 1000,
    }
    let disconnected = false
    const forget = () => {
      if (this.bridges.get(sessionId) === bridge) this.bridges.delete(sessionId)
    }

    peer.onMessage(payload => {
      if (bridge.upstream && bridge.upstream.readyState === WebSocket.OPEN) {
        this.service.recordEvent(sessionId, bridge.userId, 'client', 'signal', payload)
        bridge.upstream.send(payload)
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
      forget()
      if (bridge.upstream?.readyState === WebSocket.OPEN) {
        bridge.upstream.close(1000, 'client closed')
      }
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_closed', {})
    })

    try {
      const upstream = await this.connectUpstream(this.service.buildUpstreamWsUrl(liveId, connId), () => disconnected)
      if (disconnected) {
        upstream.close(1000, 'client closed')
        return
      }
      bridge.upstream = upstream
      this.bridges.set(sessionId, bridge)

      // 补发上游连接完成前缓冲的客户端信令帧
      for (const payload of bridge.pending.splice(0)) {
        this.service.recordEvent(sessionId, bridge.userId, 'client', 'signal', payload)
        upstream.send(payload)
      }

      upstream.on('message', data => {
        const payload = data.toString()
        peer.send(payload)
        this.service.recordEvent(sessionId, bridge.userId, 'upstream', 'signal', payload)
      })
      upstream.on('close', (code, reason) => {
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

      this.service.markSignalState(sessionId, bridge.userId, 'signal_connected', null)
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_connected', { connId })
    } catch (error) {
      if (disconnected) return
      const message = error instanceof Error ? error.message : String(error)
      this.service.markSignalState(sessionId, bridge.userId, 'signal_error', message)
      this.service.recordEvent(sessionId, bridge.userId, 'system', 'signal_connect_failed', { connId, message })
      peer.close(1011, 'upstream connect failed')
    }
  }

  private async connectUpstream(url: string, cancelled: () => boolean): Promise<WebSocket> {
    let lastError: unknown = null
    for (let attempt = 1; attempt <= UPSTREAM_CONNECT_ATTEMPTS; attempt += 1) {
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
        if (cancelled() || attempt >= UPSTREAM_CONNECT_ATTEMPTS) break
        console.warn(
          `[live] 信令上游连接失败 (${attempt}/${UPSTREAM_CONNECT_ATTEMPTS}): ${errorMessage(error)}，重试中`,
        )
        await new Promise(resolve => setTimeout(resolve, UPSTREAM_CONNECT_RETRY_DELAY_MS * attempt))
      }
    }
    throw new Error(`信令上游连接失败（已重试 ${UPSTREAM_CONNECT_ATTEMPTS} 次）：${errorMessage(lastError)}`)
  }

  /** 服务端主动挂断：向上游下发 type=5 信令 */
  sendHangup(sessionId: string, reason: string) {
    const normalizedReason = reason && reason.trim() ? reason.trim() : 'user_end'
    const bridge = this.bridges.get(sessionId)
    if (!bridge || !bridge.upstream || bridge.upstream.readyState !== WebSocket.OPEN) return false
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

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? 'unknown')
}

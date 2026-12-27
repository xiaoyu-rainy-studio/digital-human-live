import type { LiveSignalTicket } from '../types'
import { api, wsUrl } from './client'

export interface SignalConnection {
  readonly open: boolean
  readonly ready: Promise<void>
  send(payload: string): void
  close(): void
}

interface SignalObserver {
  onMessage(payload: string): void
  onClose(): void
}

export function connectLiveSignal(sessionId: string, observer: SignalObserver, archive = false): SignalConnection {
  const desktop = window.digitalHumanDesktop
  if (desktop) {
    const id = crypto.randomUUID()
    let closed = false
    let open = false
    const removeListener = desktop.onSignal(event => {
      if (event.id !== id || closed) return
      if (event.type === 'message') observer.onMessage(event.payload)
      else {
        closed = true
        removeListener()
        observer.onClose()
      }
    })
    const ready = desktop.openSignal(id, sessionId).then(() => { open = !closed }).catch(error => {
      closed = true
      removeListener()
      throw error
    })
    return {
      get open() { return open && !closed },
      ready,
      send: payload => desktop.sendSignal(id, payload),
      close() {
        if (closed) return
        closed = true
        removeListener()
        desktop.closeSignal(id)
      },
    }
  }

  let socket: WebSocket | undefined
  let closed = false
  const ready = api<LiveSignalTicket>(`/api/live/sessions/${encodeURIComponent(sessionId)}/signal-ticket`, { method: 'POST' })
    .then(ticket => new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(new Error('信令连接已关闭'))
        return
      }
      const client = new WebSocket(wsUrl(ticket.wsPath + (archive ? '&transcript=bridge' : '')))
      socket = client
      client.onopen = () => resolve()
      client.onerror = () => reject(new Error('信令连接失败，请检查会话状态或网络连通性'))
      client.onmessage = event => observer.onMessage(String(event.data || ''))
      client.onclose = () => {
        reject(new Error('信令连接已关闭'))
        observer.onClose()
      }
    }))
  return {
    get open() { return socket?.readyState === WebSocket.OPEN },
    ready,
    send: payload => socket?.send(payload),
    close() {
      if (closed) return
      closed = true
      socket?.close()
    },
  }
}

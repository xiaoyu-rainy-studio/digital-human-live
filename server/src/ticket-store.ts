import crypto from 'node:crypto'
import type { DB } from './db'

export interface IssuedTicket {
  value: string
  expiresAt: string
}

export interface SignalTicket {
  sessionId: string
  userId: string
  liveId: string
  expiresAt: number
}

const TICKET_TTL_SECONDS = 120

/**
 * 一次性信令 ticket（移植自 ViduS1SignalTicketStore）：
 * 明文只下发一次，库存 SHA-256 哈希；消费即删除（原子），TTL 120 秒。
 */
export class SignalTicketStore {
  constructor(private db: DB) {}

  issue(sessionId: string, userId: string, liveId: string): IssuedTicket {
    const ticket = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
    const now = Date.now()
    const expiresAt = now + TICKET_TTL_SECONDS * 1000
    this.db.prepare('DELETE FROM signal_tickets WHERE expires_at <= ?').run(now)
    this.db
      .prepare(
        `INSERT INTO signal_tickets (ticket_hash, session_id, user_id, live_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(hash(ticket), sessionId, userId, liveId, expiresAt, now)
    return { value: ticket, expiresAt: new Date(expiresAt).toISOString() }
  }

  consume(ticket: string | null | undefined, sessionId: string): SignalTicket | null {
    if (!ticket || !sessionId) return null
    const now = Date.now()
    const row = this.db
      .prepare(
        `DELETE FROM signal_tickets
         WHERE ticket_hash = ? AND session_id = ? AND expires_at > ?
         RETURNING session_id, user_id, live_id, expires_at`,
      )
      .get(hash(ticket), sessionId, now) as
      | { session_id: string; user_id: string; live_id: string; expires_at: number }
      | undefined
    if (!row) return null
    return {
      sessionId: row.session_id,
      userId: row.user_id,
      liveId: row.live_id,
      expiresAt: row.expires_at,
    }
  }
}

function hash(ticket: string) {
  return crypto.createHash('sha256').update(ticket, 'utf8').digest('hex')
}

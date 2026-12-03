import type { DB } from './db'
import { isTerminalStatus, LiveService } from './live-service'

const STALE_AFTER_MS = 120_000
const FORCE_END_AFTER_MS = 15 * 60_000
const CHECK_INTERVAL_MS = 60_000

/**
 * 僵尸会话清理（简化移植自 ViduS1LiveSessionCleanupService，开源版无计费结算）：
 * - 超过 120s 无心跳的非终态会话：向上游同步真实状态
 * - 超过 15min 仍非终态：本地强制置为 ended（上游侧会因 idle_timeout 自行结束）
 */
export class SessionCleanup {
  private timer: NodeJS.Timeout | null = null

  constructor(
    private db: DB,
    private service: LiveService,
  ) {}

  start() {
    this.timer = setInterval(() => this.sweepOnce(), CHECK_INTERVAL_MS)
    this.timer.unref()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  sweepOnce() {
    try {
      const staleBefore = Date.now() - STALE_AFTER_MS
      const rows = this.db
        .prepare(
          `SELECT id, user_id, live_id, status FROM live_sessions
           WHERE status NOT IN ('ended', 'failed', 'cancelled', 'closed')
             AND COALESCE(client_last_seen_at, created_at) < ?`,
        )
        .all(staleBefore) as Array<{ id: string; user_id: string; live_id: string; status: string }>
      for (const row of rows) {
        if (row.live_id) {
          void this.service.getSession(row.user_id, row.id, true).catch(() => undefined)
          continue
        }
        this.forceEnd(row.id)
      }
      const forceBefore = Date.now() - FORCE_END_AFTER_MS
      const zombies = this.db
        .prepare(
          `SELECT id, user_id FROM live_sessions
           WHERE status NOT IN ('ended', 'failed', 'cancelled', 'closed')
             AND COALESCE(client_last_seen_at, created_at) < ?`,
        )
        .all(forceBefore) as Array<{ id: string; user_id: string }>
      for (const row of zombies) {
        const still = this.db
          .prepare(`SELECT status FROM live_sessions WHERE id = ?`)
          .get(row.id) as { status: string } | undefined
        if (still && !isTerminalStatus(still.status)) this.forceEnd(row.id)
      }
    } catch (error) {
      console.warn(`[live] 清理任务异常: ${(error as Error).message}`)
    }
  }

  private forceEnd(sessionId: string) {
    this.db
      .prepare(
        `UPDATE live_sessions
         SET status = 'ended', hangup_reason = COALESCE(hangup_reason, 'stale_cleanup'), ended_at = ?, updated_at = ?
         WHERE id = ? AND status NOT IN ('ended', 'failed', 'cancelled', 'closed')`,
      )
      .run(Date.now(), Date.now(), sessionId)
  }
}

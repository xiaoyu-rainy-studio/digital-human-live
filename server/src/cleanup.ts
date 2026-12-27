import type { DB } from './db'
import type { LiveService } from './live-service'

const STALE_AFTER_MS = 120_000
const RELEASE_AFTER_MS = 15 * 60_000
const CHECK_INTERVAL_MS = 60_000

// 心跳中断时先核实上游。持续 15 分钟无法确认的记录可在历史中继续处理，
// 解除本地占用时不推断上游的结束时间、挂断原因或计费时长。
export class SessionCleanup {
  private timer: NodeJS.Timeout | null = null
  private sweeping = false

  constructor(
    private db: DB,
    private service: LiveService,
  ) {}

  start() {
    this.timer = setInterval(() => { void this.sweepOnce() }, CHECK_INTERVAL_MS)
    this.timer.unref()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async sweepOnce() {
    if (this.sweeping) return
    this.sweeping = true
    try {
      const staleBefore = Date.now() - STALE_AFTER_MS
      const rows = this.db.prepare(
        `SELECT id, user_id, live_id, updated_at FROM live_sessions
         WHERE status NOT IN ('ended', 'failed', 'cancelled', 'closed', 'unconfirmed')
           AND COALESCE(client_last_seen_at, created_at) < ?`,
      ).all(staleBefore) as Array<{ id: string; user_id: string; live_id: string | null; updated_at: number }>
      for (const row of rows) {
        if (row.live_id) {
          const result = await this.service.getSession(row.user_id, row.id, true)
          if (result.syncSucceeded) continue
        }
        // 复核心跳，避免把等待上游期间已经恢复的通话移出活跃列表。
        this.db.prepare(
          `UPDATE live_sessions SET status = 'unconfirmed', updated_at = ?
           WHERE id = ? AND updated_at = ? AND status NOT IN ('ended', 'failed', 'cancelled', 'closed')
             AND COALESCE(client_last_seen_at, created_at) < ?`,
        ).run(Date.now(), row.id, row.updated_at, Date.now() - RELEASE_AFTER_MS)
      }
    } catch (error) {
      console.warn(`[live] 清理任务异常: ${(error as Error).message}`)
    } finally {
      this.sweeping = false
    }
  }
}

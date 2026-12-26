import { computed, onBeforeUnmount, onMounted, ref, shallowReactive } from 'vue'
import { liveApi } from '../api/live'
import { validTranscriptId } from '../../../shared/transcript'
import type { LiveCallMode, LiveSession, LiveTranscriptItem } from '../types'

const PREFIX = 'dhl:transcript:v1:'

interface Pending {
  contactId: string
  sessionId: string
  callMode: LiveCallMode
  recovery: boolean
  message: { id: string; role: 'user' | 'avatar'; content: string; at: number }
  volatile?: boolean
}

// 每条消息独占一个键，其他窗口补交成功时不会覆盖本窗口刚写入的消息。
function keyOf(item: Pending) {
  return `${PREFIX}${item.contactId}:${item.sessionId}:${item.message.id}`
}

// 按序列化后的 UTF-8 字节数分批，包含请求外层字段和消息之间的逗号。
function* splitBatch(items: Pending[], fields: object) {
  const encoder = new TextEncoder()
  const size = (value: unknown) => encoder.encode(JSON.stringify(value)).length
  const limit = 4 * 1024 * 1024 - size({ ...fields, messages: [] })
  let part: Pending[] = []
  let bytes = 0
  for (const item of items) {
    const length = size(item.message)
    if (length > limit) continue // 单条超限仍保留原文，不截断或假定已保存。
    if (part.length && bytes + 1 + length > limit) {
      yield part
      part = []
      bytes = 0
    }
    bytes += (part.length ? 1 : 0) + length
    part.push(item)
  }
  if (part.length) yield part
}

function decode(key: string, raw: string | null): Pending | undefined {
  if (!raw) return
  try {
    const { contactId, sessionId, callMode, recovery, message } = JSON.parse(raw)
    const { id, role, content, at } = message
    if (![contactId, sessionId].every(value => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value))) return
    if ((callMode !== 'audio' && callMode !== 'video') || typeof recovery !== 'boolean') return
    if (typeof id !== 'string' || !id.trim() || (role !== 'user' && role !== 'avatar')) return
    if (recovery && !validTranscriptId(sessionId, role, id)) return
    if (typeof content !== 'string' || !content.trim() || !Number.isSafeInteger(at) || at < 0) return
    const record = { contactId, sessionId, callMode, recovery, message: { id, role, content, at } }
    if (keyOf(record) === key) return record
  } catch {
    // 单条缓存损坏不影响其他通话。
  }
}

export function useTranscriptRecovery(options: { authorized: () => boolean; onSaved: () => void }) {
  const pending = shallowReactive(new Map<string, Pending>())
  const pendingCount = computed(() => pending.size)
  const volatileCount = computed(() => [...pending.values()].filter(item => item.volatile).length)
  const retrying = ref(false)

  let retryRequested = false

  function store(item: Pending) {
    const { volatile, ...record } = item
    const key = keyOf(record)
    try {
      localStorage.setItem(key, JSON.stringify(record))
      pending.set(key, record)
    } catch {
      if (!volatile) pending.set(key, { ...record, volatile: true })
    }
  }

  function enqueue(session: LiveSession, item: LiveTranscriptItem) {
    const { contactId, sessionId, callMode } = session
    const { id, role, text, at } = item
    if (!contactId || !sessionId || role === 'system' || !id.trim() || !text.trim()) return
    const recovery = session.transcriptStorage === 'bridge'
    if (recovery && !validTranscriptId(sessionId, role, id)) return
    const record: Pending = {
      contactId, sessionId, callMode, recovery,
      message: { id, role, content: text, at },
    }
    if (!pending.has(keyOf(record))) store(record)
  }

  function readQueue(changedKey?: string) {
    if (!options.authorized()) return
    try {
      const keys = changedKey ? [changedKey] : new Set([...Object.keys(localStorage), ...pending.keys()])
      for (const key of keys) {
        if (!key.startsWith(PREFIX)) continue
        const record = decode(key, localStorage.getItem(key))
        if (record) pending.set(key, record)
        else if (!pending.get(key)?.volatile) pending.delete(key)
      }
    } catch {
      // 浏览器禁止访问存储时，保留本窗口的待补交记录。
    }
  }

  function restore() {
    readQueue()
  }

  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key.startsWith(PREFIX)) readQueue(event.key ?? undefined)
  }
  onMounted(() => window.addEventListener('storage', onStorage))
  onBeforeUnmount(() => window.removeEventListener('storage', onStorage))

  function remove(key: string) {
    pending.delete(key)
    try { localStorage.removeItem(key) } catch { /* 再次恢复时服务端会按原事件 ID 去重。 */ }
  }

  function forget(contactId: string) {
    restore()
    for (const [key, record] of pending) {
      if (record.contactId === contactId) remove(key)
    }
  }

  async function retry() {
    if (!options.authorized() || !pending.size) return
    if (retrying.value) {
      retryRequested = true
      return
    }
    retrying.value = true
    let saved = false
    try {
      const batches = new Map<string, Pending[]>()
      for (const record of pending.values()) {
        const key = `${record.contactId}:${record.sessionId}:${record.callMode}:${record.recovery}`
        const batch = batches.get(key)
        if (batch) batch.push(record)
        else batches.set(key, [record])
      }
      for (const batch of batches.values()) {
        if (!options.authorized()) break
        const { contactId, sessionId, callMode, recovery } = batch[0]
        try {
          // 不使用当前表单。核对原会话的联系人后才能传送缓存的正文。
          const session = await liveApi.getSession(sessionId, false)
          if (!options.authorized()) break
          if (session.sessionId !== sessionId || session.contactId !== contactId || session.callMode !== callMode) continue
          if (session.contactExists === false) {
            forget(contactId)
            continue
          }
          const fields = { sessionId, callMode, ...(recovery ? { recovery: true } : {}) }
          batch.sort((a, b) => a.message.at - b.message.at)
          for (const part of splitBatch(batch, fields)) {
            if (!options.authorized()) break
            const items = part.filter(item => pending.has(keyOf(item)))
            if (!items.length) continue
            await liveApi.appendCallHistory(contactId, { ...fields, messages: items.map(item => item.message) })
            // saved=0 也表示请求成功，可能由另一窗口先行写入。
            for (const item of items) remove(keyOf(item))
            saved = true
          }
        } catch {
          // 保持原队列，不能把等待请求时已被删除的联系人记录重新加入。
        }
      }
    } finally {
      // 前面的成功批次可能刚刚腾出了本机存储空间。
      for (const item of pending.values()) if (item.volatile) store(item)
      retrying.value = false
      if (saved) options.onSaved()
      if (retryRequested) {
        retryRequested = false
        void retry()
      }
    }
  }

  return { enqueue, restore, retry, forget, pendingCount, volatileCount, retrying }
}

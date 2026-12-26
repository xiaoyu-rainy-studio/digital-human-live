import { computed, onBeforeUnmount, onMounted, shallowReactive } from 'vue'
import type { LiveContactMessage, LiveTranscriptItem } from '../types'

// 未关联的转写只保存在当前设备。与需要补交给联系人的队列分开，永不进入上传流程。
const prefix = 'dhl:local-transcript:v1:'
const sessionPrefix = (id: string) => prefix + id + ':'

export function useLocalTranscripts() {
  const unsaved = shallowReactive(new Map<string, LiveTranscriptItem>())
  const volatileCount = computed(() => unsaved.size)
  const sessions = shallowReactive(new Set<string>())

  function refresh() {
    try {
      const keys = [...Object.keys(localStorage), ...unsaved.keys()]
      sessions.clear()
      for (const key of keys) {
        if (key.startsWith(prefix)) sessions.add(key.slice(prefix.length).split(':')[0])
      }
    } catch { /* 禁用存储时仍可读本窗口的消息。 */ }
  }

  let refreshTimer: number | undefined
  function onStorage(event: StorageEvent) {
    if (event.key && !event.key.startsWith(prefix)) return
    if (event.key && event.newValue != null) {
      sessions.add(event.key.slice(prefix.length).split(':')[0])
      return
    }
    // 其他窗口清除整通转写时，每条消息都会触发一次事件，只需重读一次索引。
    window.clearTimeout(refreshTimer)
    refreshTimer = window.setTimeout(refresh, 100)
  }
  onMounted(() => window.addEventListener('storage', onStorage))
  onBeforeUnmount(() => {
    window.clearTimeout(refreshTimer)
    window.removeEventListener('storage', onStorage)
  })

  function store(key: string, item: LiveTranscriptItem) {
    try {
      localStorage.setItem(key, JSON.stringify(item))
      unsaved.delete(key)
    } catch {
      unsaved.set(key, item)
    }
  }

  function save(sessionId: string, item: LiveTranscriptItem, index: number) {
    if (!sessionId || item.role === 'system' || !item.text.trim()) return
    // 每通会话只有一个拨号窗口，序号保留同一毫秒内的消息顺序。
    store(sessionPrefix(sessionId) + String(index).padStart(10, '0'), item)
    sessions.add(sessionId)
  }

  function retry() {
    for (const [key, item] of unsaved) store(key, item)
  }

  function read(sessionId: string) {
    const keys = new Set(unsaved.keys())
    try {
      for (const key of Object.keys(localStorage)) keys.add(key)
    } catch { /* 仍尝试显示内存中的记录。 */ }
    const messages: LiveContactMessage[] = []
    for (const key of [...keys].filter(k => k.startsWith(sessionPrefix(sessionId))).sort()) {
      try {
        const item = unsaved.get(key) ?? JSON.parse(localStorage.getItem(key) || 'null')
        if (!item || (item.role !== 'user' && item.role !== 'avatar') || typeof item.text !== 'string') continue
        messages.push({ id: key, role: item.role === 'user' ? 'user' : 'assistant', content: item.text })
      } catch { /* 一条损坏不影响其余记录。 */ }
    }
    return messages
  }

  function forget(sessionId: string) {
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(sessionPrefix(sessionId))) localStorage.removeItem(key)
      }
    } catch {
      return false
    }
    for (const key of unsaved.keys()) {
      if (key.startsWith(sessionPrefix(sessionId))) unsaved.delete(key)
    }
    sessions.delete(sessionId)
    return true
  }

  return { sessions, volatileCount, refresh, save, read, retry, forget }
}

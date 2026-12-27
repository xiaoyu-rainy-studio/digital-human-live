<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { liveApi } from '../api/live'
import type { LiveContactMessage, LiveTranscriptItem } from '../types'

type Line = LiveContactMessage | LiveTranscriptItem
const props = defineProps<{
  sessionId: string
  items?: Line[]
  contactId?: string
  version?: number
}>()

const busy = ref(false)
const notice = ref('')
const failed = ref(false)
let generation = 0

function reset() {
  generation++
  busy.value = failed.value = false
  notice.value = ''
}

// 关闭、切换通话或补存完成时，让正在读取的旧分页结果失效。
watch(() => [props.sessionId, props.contactId, props.items, props.version], reset, { flush: 'sync' })
onBeforeUnmount(reset)

function format(items: Line[]) {
  return items.filter(item => item.role !== 'system')
    .map(item => `[${item.role === 'user' ? '我' : '数字人'}] ${'text' in item ? item.text : item.content}`)
    .join('\n')
}

async function readHistory(contactId: string, sessionId: string, request: number) {
  // 每页内部已按时间正序排列，before 从最新的一页向前翻。独立读取，不影响弹窗滚动位置。
  const pages: string[] = []
  const cursors = new Set<string>()
  const limit = 100
  let before: string | undefined
  let count = 0
  while (request === generation) {
    const page = await liveApi.listMessages(contactId, limit, before, sessionId)
    if (request !== generation) return
    if (!page.length) break
    before = page[0].id
    if (!before || cursors.has(before)) throw new Error('分页位置无效')
    cursors.add(before)
    pages.push(format(page))
    count += page.length
    if (page.length < limit) break
    notice.value = `已读取 ${count} 条…`
  }
  return pages.reverse().join('\n')
}

function download(text: string) {
  const file = new Blob(['\uFEFF', text.replace(/\r\n?|\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' })
  const link = document.createElement('a')
  const url = URL.createObjectURL(file)
  try {
    link.href = url
    link.download = `通话转写-${props.sessionId}.txt`
    link.click()
  } finally {
    // 等下载接管 Blob 后再释放，避免大文件被提前回收。
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}

async function output(action: 'copy' | 'download') {
  if (busy.value || !props.sessionId) return
  const request = generation
  busy.value = true
  failed.value = false
  notice.value = '正在读取转写…'
  let error = '未能读取全部转写，请重试。'
  try {
    // 通话页与本机历史直接使用内存里的文字，不访问联系人接口。
    const text = props.items ? format(props.items)
      : props.contactId ? await readHistory(props.contactId, props.sessionId, request) : ''
    if (request !== generation) return
    if (!text) {
      failed.value = true
      notice.value = '没有可导出的转写。'
      return
    }
    if (action === 'download') {
      error = '无法下载，请尝试复制。'
      download(text)
      notice.value = '已请求下载'
    } else {
      error = '无法复制，请尝试导出 TXT。'
      await navigator.clipboard.writeText(text)
      if (request === generation) notice.value = '已复制'
    }
  } catch {
    if (request === generation) {
      failed.value = true
      notice.value = error
    }
  } finally {
    if (request === generation) busy.value = false
  }
}
</script>

<template>
  <div class="transcript-actions">
    <span role="status" :class="{ failed }">{{ notice }}</span>
    <button type="button" class="link-btn" :disabled="busy" @click="output('copy')">复制本次转写</button>
    <button type="button" class="link-btn" :disabled="busy" @click="output('download')">导出 TXT</button>
  </div>
</template>

<style scoped>
.transcript-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px 12px; color: var(--text-dim); font-size: 12px; }
.transcript-actions span:empty { display: none; }
.transcript-actions .failed { color: var(--danger); }
.link-btn { padding-block: 5px; }
.link-btn:disabled { opacity: .5; cursor: wait; }
</style>

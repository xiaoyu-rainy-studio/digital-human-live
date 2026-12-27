<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { liveApi } from '../api/live'
import type { useLocalTranscripts } from '../composables/useLocalTranscripts'
import type { LiveCallMode, LiveContact, LiveContactMessage, LiveSession } from '../types'

const props = defineProps<{
  version: number
  activeSessionId?: string
  inCall: boolean
  local: ReturnType<typeof useLocalTranscripts>
}>()
const emit = defineEmits<{
  transcript: [session: LiveSession]
  'contact-synced': []
  'local-transcript': [sessionId: string, messages: LiveContactMessage[]]
  cleared: [sessionId: string]
  'use-contact': [contact: LiveContact, mode: LiveCallMode]
}>()
const PAGE_SIZE = 30
const sessions = ref<LiveSession[]>([])
const loading = ref(false)
const hasOlder = ref(false)
const loadingOlder = ref(false)
const olderError = ref(false)
const errorText = ref('')
const expandedId = ref('')
const syncingId = ref('')
const retrying = ref(false)
const syncNotice = ref('')
const selecting = ref('')
let request = 0
onBeforeUnmount(() => { selecting.value = '' })

watch(() => props.version, refresh, { immediate: true })

async function refresh() {
  props.local.refresh()
  const id = ++request
  loading.value = true
  loadingOlder.value = false
  olderError.value = false
  errorText.value = ''
  try {
    const rows = await liveApi.listSessions(PAGE_SIZE + 1)
    if (id !== request) return
    sessions.value = rows.slice(0, PAGE_SIZE)
    hasOlder.value = rows.length > PAGE_SIZE
    if (!sessions.value.some(item => item.sessionId === expandedId.value)) expandedId.value = ''
    syncNotice.value = ''
  } catch {
    if (id === request) errorText.value = '通话记录加载失败，请刷新重试。'
  } finally {
    if (id === request) loading.value = false
  }
}

async function loadOlder() {
  const last = sessions.value[sessions.value.length - 1]
  if (!last || loading.value || loadingOlder.value) return
  const id = ++request
  loadingOlder.value = true
  olderError.value = false
  try {
    const rows = await liveApi.listSessions(PAGE_SIZE + 1, last.sessionId)
    if (id !== request) return
    sessions.value.push(...rows.slice(0, PAGE_SIZE))
    hasOlder.value = rows.length > PAGE_SIZE
  } catch {
    if (id === request) olderError.value = true
  } finally {
    if (id === request) loadingOlder.value = false
  }
}

function toggle(id: string) {
  selecting.value = ''
  expandedId.value = expandedId.value === id ? '' : id
  syncNotice.value = ''
}

function showLocal(id: string) {
  const messages = props.local.read(id)
  if (messages.length) emit('local-transcript', id, messages)
  else syncNotice.value = '本机没有可读取的转写，请刷新记录。'
}

function clearLocal(id: string) {
  if (id === props.activeSessionId || !window.confirm('清除这次通话在本机保存的全部转写？清除后无法恢复，通话记录会保留。')) return
  if (!props.local.forget(id)) {
    syncNotice.value = '无法访问本机存储，请检查浏览器设置后重试。'
    return
  }
  emit('cleared', id)
  syncNotice.value = '已清除本次转写'
}

async function useContact(session: LiveSession) {
  if (props.inCall || !session.contactId || selecting.value) return
  const id = session.sessionId
  selecting.value = id
  syncNotice.value = ''
  try {
    const contact = await liveApi.getContact(session.contactId)
    if (selecting.value === id && expandedId.value === id && !props.inCall) emit('use-contact', contact, session.callMode)
  } catch {
    if (selecting.value === id && expandedId.value === id) syncNotice.value = '未能载入联系人，请刷新记录后重试。'
  } finally {
    if (selecting.value === id) selecting.value = ''
  }
}

async function sync(id: string, retry = false) {
  if (syncingId.value) return
  syncingId.value = id
  retrying.value = retry
  syncNotice.value = ''
  try {
    const result = retry ? await liveApi.hangup(id, 'user_end', true) : await liveApi.getSession(id, true)
    if (result.syncSucceeded === false) throw new Error()
    const entry = sessions.value.find(item => item.sessionId === id)
    if (entry) {
      const { status, billedSeconds, billingConfirmed, canRetryHangup, hangupReason, errorMessage } = result
      Object.assign(entry, { status, billedSeconds, billingConfirmed, canRetryHangup, hangupReason, errorMessage })
      if (entry.contactId && result.syncSucceeded && isEnded(status)) emit('contact-synced')
    }
    if (id === expandedId.value) {
      syncNotice.value = !isEnded(result.status)
        ? '上游尚未确认结束，请稍后再同步。'
        : result.billingConfirmed ? '已同步上游记录' : '通话已结束，上游尚未返回计费时长。'
    }
  } catch {
    if (id === expandedId.value) syncNotice.value = retry ? '暂时无法确认挂断结果，请检查网络后再同步。' : '未能同步上游状态，已保留本地记录。'
  } finally {
    syncingId.value = ''
    retrying.value = false
  }
}

function isEnded(status: string) {
  return ['ended', 'closed', 'cancelled', 'failed'].includes(status)
}

const statusNames: Record<string, string> = {
  created: '已创建', ready: '通话中', signal_connected: '已连接', signal_error: '连接异常',
  ending: '结束中', ended: '已结束', closed: '已结束', failed: '失败', cancelled: '已取消', unconfirmed: '待核实',
}
const reasons: Record<string, string> = {
  user_end: '主动挂断', remote_end: '对方挂断', client_disconnected: '客户端断开', signal_closed: '信令断开',
  client_start_failed: '接入失败', no_video: '未收到画面', ready_timeout: '等待超时',
  idle_timeout: '空闲超时', stale_cleanup: '长时间未响应',
}

function formatTime(iso?: string) {
  if (!iso) return '刚创建'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatSeconds(seconds = 0) {
  return `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`
}
</script>

<template>
  <div>
    <div class="field-label">
      通话记录
      <button class="btn small" :disabled="loading || !!syncingId" @click="refresh">{{ loading ? '加载中…' : '刷新' }}</button>
    </div>
    <div v-if="errorText" class="field-error" role="alert">{{ errorText }}</div>
    <div class="list">
      <div v-for="session in sessions" :key="session.sessionId" class="card">
        <button class="card-row history-row" :aria-expanded="expandedId === session.sessionId" @click="toggle(session.sessionId)">
          <span class="card-main">
            <span class="card-title">
              {{ session.contactName || (session.callMode === 'video' ? '视频通话' : '语音通话') }}
              <span class="badge" :class="['failed', 'signal_error'].includes(session.status) ? 'err' : !isEnded(session.status) ? 'warn' : ''">
                {{ statusNames[session.status] || session.status }}
              </span>
            </span>
            <span class="card-sub">
              {{ formatTime(session.createdAt) }}
              <template v-if="session.contactName"> · {{ session.callMode === 'video' ? '视频' : '语音' }}</template>
              <template v-if="session.hasTranscript && session.contactName"> · 有转写</template>
              <template v-else-if="!session.contactId && local.sessions.has(session.sessionId)"> · 本机转写</template>
            </span>
            <span class="card-sub">
              {{ session.billingConfirmed ? '计费时长 ' + formatSeconds(session.billedSeconds) : '计费时长待确认' }}
              <template v-if="session.hangupReason"> · {{ reasons[session.hangupReason] || session.hangupReason }}</template>
            </span>
          </span>
          <span aria-hidden="true">{{ expandedId === session.sessionId ? '−' : '＋' }}</span>
        </button>
        <div v-if="expandedId === session.sessionId" class="history-detail">
          <div v-if="session.voice">音色 {{ session.voice }}</div>
          <div v-if="session.persona">人设 {{ session.persona.slice(0, 200) }}{{ session.persona.length > 200 ? '…' : '' }}</div>
          <div>会话 ID {{ session.sessionId }}</div>
          <div v-if="session.liveId">Live ID {{ session.liveId }}</div>
          <div v-if="session.errorMessage" class="field-error">{{ session.errorMessage }}</div>
          <div v-if="session.liveId" class="card-actions">
            <button v-if="session.hasTranscript && session.contactId && session.contactName"
              class="btn small primary" @click="emit('transcript', session)">查看本次转写</button>
            <template v-if="!session.contactId && local.sessions.has(session.sessionId)">
              <button class="btn small primary" @click="showLocal(session.sessionId)">查看本机转写</button>
              <button v-if="isEnded(session.status) || session.status === 'unconfirmed'"
                class="btn small ghost" @click="clearLocal(session.sessionId)">清除本机转写</button>
            </template>
            <button v-if="session.contactId && session.contactName && !inCall" class="btn small"
              :disabled="!!selecting" title="载入联系人当前档案和上次通话模式，确认后再拨号" @click="useContact(session)">
              {{ selecting === session.sessionId ? '载入中…' : '带入通话设置' }}
            </button>
            <button class="btn small" :disabled="!!syncingId || loading" @click="sync(session.sessionId)">
              {{ syncingId === session.sessionId && !retrying ? '同步中…' : '同步状态和计费时长' }}
            </button>
            <button v-if="session.canRetryHangup && session.sessionId !== activeSessionId"
              class="btn small danger" :disabled="!!syncingId || loading" @click="sync(session.sessionId, true)">
              {{ syncingId === session.sessionId && retrying ? '正在确认…' : '重试挂断' }}
            </button>
          </div>
          <div v-if="syncNotice" role="status">{{ syncNotice }}</div>
        </div>
      </div>
      <div v-if="!sessions.length && !loading && !errorText" class="empty">还没有通话记录</div>
      <button v-if="hasOlder" class="btn small ghost" :disabled="loading || loadingOlder" @click="loadOlder">
        {{ loadingOlder ? '正在加载…' : olderError ? '加载失败，点击重试' : '加载更早的通话' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.history-row { background: none; color: inherit; width: 100%; padding: 0; border: 0; cursor: pointer; text-align: left; }
.card-sub { display: block; }
.history-detail { border-top: 1px solid var(--border); margin-top: 10px; padding-top: 10px; font-size: 12.5px; line-height: 1.8; color: var(--text-dim); overflow-wrap: anywhere; }
.history-detail .btn { margin-top: 8px; }
.history-detail .card-actions { flex-wrap: wrap; }
</style>

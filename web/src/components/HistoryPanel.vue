<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { api } from '../api/client'
import type { LiveSession } from '../types'

const props = defineProps<{ version: number }>()

const sessions = ref<LiveSession[]>([])
const loading = ref(false)
const expandedId = ref<string | null>(null)

const version = computed(() => props.version)

onMounted(() => void refresh())

watch(version, () => void refresh())

async function refresh() {
  loading.value = true
  try {
    sessions.value = await api<LiveSession[]>('/api/live/sessions?limit=30')
  } catch {
    // 静默失败，保留旧列表
  } finally {
    loading.value = false
  }
}

function statusBadge(status: string) {
  if (['ended', 'closed', 'cancelled'].includes(status)) return { text: '已结束', cls: '' }
  if (status === 'failed') return { text: '失败', cls: 'err' }
  if (['ready', 'signal_connected'].includes(status)) return { text: '通话中', cls: 'ok' }
  return { text: status, cls: 'warn' }
}

function formatTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatSeconds(seconds?: number) {
  const value = Math.max(0, Number(seconds || 0))
  const m = Math.floor(value / 60)
  const s = value % 60
  return `${m} 分 ${String(s).padStart(2, '0')} 秒`
}
</script>

<template>
  <div>
    <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px">
      <div class="field-label" style="margin: 0">通话记录（{{ sessions.length }}）</div>
      <button class="btn small" :disabled="loading" @click="refresh">刷新</button>
    </div>

    <div class="list">
      <div v-for="session in sessions" :key="session.sessionId" class="card">
        <div class="card-row" style="cursor: pointer" @click="expandedId = expandedId === session.sessionId ? null : session.sessionId">
          <div style="font-size: 20px">{{ session.callMode === 'video' ? '📷' : '🎙️' }}</div>
          <div class="card-main">
            <div class="card-title">
              {{ formatTime(session.createdAt) || '刚创建' }}
              <span class="badge" :class="statusBadge(session.status).cls">{{ statusBadge(session.status).text }}</span>
            </div>
            <div class="card-sub">
              计费时长 {{ formatSeconds(session.billedSeconds) }}
              <template v-if="session.hangupReason"> · {{ session.hangupReason }}</template>
            </div>
          </div>
        </div>
        <div v-if="expandedId === session.sessionId" style="margin-top: 10px; border-top: 1px solid var(--border); padding-top: 10px; font-size: 12.5px; color: var(--text-dim); line-height: 1.8; word-break: break-all">
          <div>会话 ID：{{ session.sessionId }}</div>
          <div v-if="session.liveId">Live ID：{{ session.liveId }}</div>
          <div v-if="session.voice">音色：{{ session.voice }}</div>
          <div v-if="session.persona" style="margin-top: 4px">人设：{{ session.persona.slice(0, 200) }}{{ session.persona.length > 200 ? '…' : '' }}</div>
        </div>
      </div>
      <div v-if="!sessions.length && !loading" class="empty">还没有通话记录</div>
    </div>
  </div>
</template>

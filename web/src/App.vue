<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { api, fetchBootstrap, getToken, setToken, type BootstrapInfo } from './api/client'
import { useLiveSession } from './composables/useLiveSession'
import type { LiveContact, LiveSession, LiveTranscriptItem } from './types'
import TokenGate from './components/TokenGate.vue'
import ConfigPanel from './components/ConfigPanel.vue'
import CallStage from './components/CallStage.vue'
import VoiceManager from './components/VoiceManager.vue'
import ContactsPanel from './components/ContactsPanel.vue'
import HistoryPanel from './components/HistoryPanel.vue'

type Tab = 'call' | 'voices' | 'contacts' | 'history'

const live = useLiveSession({
  onCallStarted: () => {
    void refreshHistorySoon()
  },
  onCallEnded: payload => {
    void saveCallHistory(payload.session, payload.transcripts)
    void refreshHistorySoon()
  },
})

const bootstrap = ref<BootstrapInfo | null>(null)
const gateVisible = ref(false)
const tab = ref<Tab>('call')
const contacts = ref<LiveContact[]>([])
const historyVersion = ref(0)
const desktop = Boolean(window.digitalHumanDesktop)

function handleUnauthorized() {
  setToken('')
  gateVisible.value = true
}

onMounted(async () => {
  window.addEventListener('dhl:unauthorized', handleUnauthorized)
  try {
    bootstrap.value = await fetchBootstrap()
    if (bootstrap.value.authRequired && !getToken()) {
      gateVisible.value = true
      return
    }
    if (bootstrap.value.authRequired) {
      gateVisible.value = !(await tryAuthedCall())
    }
  } catch {
    gateVisible.value = false
  }
  void live.loadVoiceOptions()
})

onBeforeUnmount(() => {
  window.removeEventListener('dhl:unauthorized', handleUnauthorized)
  if (historyTimer != null) window.clearTimeout(historyTimer)
})

async function tryAuthedCall() {
  try {
    await fetch('/api/live/sessions?limit=1', { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(async res => {
        const envelope = await res.json().catch(() => null)
        if (!res.ok || !envelope?.success) throw new Error(envelope?.message || '鉴权失败')
      })
    return true
  } catch {
    return false
  }
}

function handleUnlocked() {
  gateVisible.value = false
  void live.loadVoiceOptions(true)
}

function handleLocked() {
  gateVisible.value = true
}

function switchTab(next: Tab) {
  tab.value = next
}

async function refreshProvider() {
  bootstrap.value = await fetchBootstrap()
  void live.loadVoiceOptions(true)
}

function useContactForCall(contact: LiveContact) {
  live.form.persona = contact.persona || live.form.persona
  live.form.imageUri = contact.avatarUri || live.form.imageUri
  live.form.voice = contact.voice || live.form.voice
  live.form.knowledgeTitle = contact.knowledgeTitle || ''
  live.form.knowledgeUri = contact.knowledgeUri || ''
  live.form.knowledgeText = contact.knowledgeText || ''
  live.form.contactId = contact.id
  tab.value = 'call'
}

async function saveCallHistory(session: LiveSession | null, transcripts: LiveTranscriptItem[]) {
  const contactId = session?.contactId || live.form.contactId
  const dialog = transcripts.filter(item => item.role === 'user' || item.role === 'avatar')
  if (!contactId || dialog.length === 0) return
  try {
    await api(`/api/live/contacts/${encodeURIComponent(contactId)}/call-history`, {
      method: 'POST',
      body: {
        sessionId: session?.sessionId,
        callMode: session?.callMode || live.form.callMode,
        messages: dialog.map(item => ({ id: item.id, role: item.role, content: item.text })),
      },
    })
  } catch {
    // 通话转写保存失败不打扰用户
  }
}

let historyTimer: number | null = null
function refreshHistorySoon() {
  if (historyTimer != null) window.clearTimeout(historyTimer)
  historyTimer = window.setTimeout(() => {
    historyVersion.value += 1
    historyTimer = null
  }, 800)
}

const stateText: Record<string, string> = {
  idle: '待开始',
  creating: '创建中…',
  connecting_signal: '连接信令…',
  joining_rtc: '加入 RTC…',
  waiting_ready: '等待数字人就绪…',
  ready: '通话中',
  ending: '挂断中…',
  ended: '已结束',
  failed: '失败',
}
</script>

<template>
  <div class="app">
    <header class="app-header">
      <div class="brand">
        <div class="brand-mark">DH</div>
        <div>
          实时数字人对话
          <div class="brand-sub">Realtime Digital Human · 开源自部署</div>
        </div>
        <span v-if="bootstrap" class="provider-badge">{{ bootstrap.providerLabel }}</span>
      </div>
      <div class="header-right">
        <span
          class="status-pill"
          :data-active="live.inCall.value"
          :data-state="live.state.value"
        >
          <span class="dot" />
          {{ stateText[live.state.value] || live.state.value }}
        </span>
      </div>
    </header>

    <TokenGate v-if="gateVisible" @unlocked="handleUnlocked" />
    <template v-else>
      <main class="app-main">
        <aside class="side-panel">
          <nav class="tabs">
            <button class="tab" :class="{ active: tab === 'call' }" @click="switchTab('call')">通话</button>
            <button class="tab" :class="{ active: tab === 'voices' }" @click="switchTab('voices')">音色</button>
            <button class="tab" :class="{ active: tab === 'contacts' }" @click="switchTab('contacts')">联系人</button>
            <button class="tab" :class="{ active: tab === 'history' }" @click="switchTab('history')">历史</button>
          </nav>
          <div class="tab-body">
            <ConfigPanel
              v-show="tab === 'call'"
              :live="live"
              :bootstrap="bootstrap"
              @go-voices="switchTab('voices')"
              @provider-configured="refreshProvider"
            />
            <VoiceManager
              v-show="tab === 'voices'"
              :live="live"
              :clone-enabled="bootstrap?.cloneEnabled ?? true"
              :desktop="desktop"
            />
            <ContactsPanel
              v-show="tab === 'contacts'"
              :live="live"
              :contacts="contacts"
              :chat-enabled="bootstrap?.chatEnabled ?? false"
              @contacts-changed="list => (contacts = list)"
              @use-for-call="useContactForCall"
            />
            <HistoryPanel v-show="tab === 'history'" :version="historyVersion" />
          </div>
        </aside>

        <CallStage :live="live" />
      </main>
    </template>
  </div>
</template>

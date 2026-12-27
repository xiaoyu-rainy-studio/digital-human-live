<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ApiError, getToken, setToken, type BootstrapInfo } from './api/client'
import { liveApi } from './api/live'
import { stateText, useLiveSession } from './composables/useLiveSession'
import { useTranscriptRecovery } from './composables/useTranscriptRecovery'
import { useLocalTranscripts } from './composables/useLocalTranscripts'
import type { LiveCallMode, LiveContact, LiveCreateContactInput, LiveSession } from './types'
import TokenGate from './components/TokenGate.vue'
import ConfigPanel from './components/ConfigPanel.vue'
import CallStage from './components/CallStage.vue'
import VoiceManager from './components/VoiceManager.vue'
import ContactsPanel from './components/ContactsPanel.vue'
import ConversationDialog from './components/ConversationDialog.vue'
import HistoryPanel from './components/HistoryPanel.vue'

const tabs = { call: '通话', voices: '音色', contacts: '联系人', history: '历史' }
type Tab = keyof typeof tabs
const tab = ref<Tab>('call')
const tabBody = ref<HTMLElement>()
const main = ref<HTMLElement>()
const stage = ref<InstanceType<typeof CallStage>>()
const contactsPanel = ref<InstanceType<typeof ContactsPanel>>()
const conversation = ref<InstanceType<typeof ConversationDialog>>()
const bootstrap = ref<BootstrapInfo | null>(null)
const loading = ref(true)
const startupError = ref('')
const gateVisible = ref(false)
const contactsOpened = ref(false)
const linked = shallowRef<LiveContact>()
const savingContact = ref(false)
const profileNotice = ref('')
const contactsVersion = ref(0)
const historyVersion = ref(0)
let removeProviderListener: (() => void) | undefined

const recovery = useTranscriptRecovery({
  authorized: () => Boolean(bootstrap.value && !loading.value && !gateVisible.value && !startupError.value),
  onSaved: () => {
    contactsVersion.value++
    historyVersion.value++
  },
})
const local = useLocalTranscripts()
const { pendingCount, retrying } = recovery
const volatileCount = computed(() => recovery.volatileCount.value + local.volatileCount.value)
watch(() => volatileCount.value > 0, (atRisk, _, cleanup) => {
  if (!atRisk) return
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault()
    event.returnValue = true
  }
  window.addEventListener('beforeunload', warn)
  cleanup(() => window.removeEventListener('beforeunload', warn))
}, { flush: 'sync' })

function retryTranscripts() {
  local.retry()
  void recovery.retry()
}

const live = useLiveSession({
  providerConfigured: () => bootstrap.value?.providerConfigured === true,
  onSessionsChanged: () => { historyVersion.value++ },
  onUnconfirmed: recovery.enqueue,
  onLocalTranscript: local.save,
  onCallEnded(session) {
    if (session.contactId) contactsVersion.value++
    retryTranscripts()
  },
})
const selectedContact = computed(() => linked.value?.id === live.form.contactId ? linked.value : undefined)

function handleUnauthorized() {
  setToken('')
  gateVisible.value = true
  void live.hangup()
}

async function initialize() {
  loading.value = true
  startupError.value = ''
  try {
    const info = await liveApi.bootstrap()
    bootstrap.value = info
    gateVisible.value = info.authRequired && !getToken()
    if (gateVisible.value) return
    if (info.authRequired) await liveApi.listSessions(1)
    void live.loadVoiceOptions()
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      startupError.value = '无法读取服务配置，请检查服务和网络连接。'
    }
  } finally {
    loading.value = false
    restoreTranscripts()
  }
}

onMounted(() => {
  window.addEventListener('dhl:unauthorized', handleUnauthorized)
  window.addEventListener('online', recoverConnection)
  window.addEventListener('pageshow', handlePageShow)
  removeProviderListener = window.digitalHumanDesktop?.onProviderChanged(async () => {
    try {
      bootstrap.value = await liveApi.bootstrap()
      void live.loadVoiceOptions(true)
    } catch {
      live.errorText.value = '读取桌面服务配置失败，请重新打开应用。'
    }
  })
  void initialize()
})

onBeforeUnmount(() => {
  window.removeEventListener('dhl:unauthorized', handleUnauthorized)
  window.removeEventListener('online', recoverConnection)
  window.removeEventListener('pageshow', handlePageShow)
  removeProviderListener?.()
})

function handleUnlocked() {
  gateVisible.value = false
  void live.loadVoiceOptions(true)
  restoreTranscripts()
}

function restoreTranscripts() {
  recovery.restore()
  retryTranscripts()
}

function recoverConnection() {
  if (loading.value || gateVisible.value) return
  if (startupError.value) void initialize()
  else restoreTranscripts()
}

function handlePageShow(event: PageTransitionEvent) {
  if (!event.persisted) return
  recoverConnection()
  contactsVersion.value++
  historyVersion.value++
}

function switchTab(next: Tab) {
  if (next === 'contacts') contactsOpened.value = true
  tab.value = next
  if (tabBody.value) tabBody.value.scrollTop = 0
  if (main.value) main.value.scrollTop = 0
}

async function saveAsContact() {
  contactsOpened.value = true
  await nextTick()
  contactsPanel.value?.openFromCall()
}

function profile(contact: LiveContact) {
  return {
    persona: contact.persona,
    imageUri: contact.avatarUri,
    voice: contact.voice || 'Tina',
    knowledgeTitle: contact.knowledgeTitle,
    knowledgeUri: contact.knowledgeUri,
    knowledgeText: contact.knowledgeText || '',
  }
}

const profileKeys = ['persona', 'imageUri', 'voice', 'knowledgeTitle', 'knowledgeUri', 'knowledgeText'] as const
const initialForm = { ...live.form }
const profileChanges = computed(() => {
  const contact = selectedContact.value
  if (!contact) return
  const previous = profile(contact)
  const changes: Partial<LiveCreateContactInput> = {}
  for (const key of profileKeys) {
    const value = live.form[key]?.trim() || ''
    if (value !== previous[key]) changes[key === 'imageUri' ? 'avatarUri' : key] = value
  }
  return Object.keys(changes).length ? changes : undefined
})

watch(profileChanges, () => { profileNotice.value = '' }, { flush: 'sync' })

function wouldReplaceDraft(incoming: ReturnType<typeof profile>) {
  // 开场白只属于通话页。解除关联或档案已找不到时，也要保护保留在表单里的资料。
  if (live.form.greetingInstruction?.trim()) return true
  const current = selectedContact.value
  const baseline = current && !live.contactMissing.value ? profile(current) : initialForm
  return profileKeys.some(key => {
    const value = live.form[key]?.trim() || ''
    return value !== (baseline[key] || '') && value !== incoming[key]
  })
}

function useContactForCall(contact: LiveContact, keepGreeting = false, mode?: LiveCallMode) {
  if (live.inCall.value) return
  const incoming = profile(contact)
  if (!keepGreeting && wouldReplaceDraft(incoming) && !window.confirm('载入联系人档案会覆盖通话页的临时修改，确定继续吗？')) return
  linked.value = contact
  live.contactMissing.value = false
  profileNotice.value = ''
  Object.assign(live.form, incoming, {
    contactId: contact.id,
    callMode: mode || live.form.callMode,
    greetingInstruction: keepGreeting ? live.form.greetingInstruction : '',
  })
  switchTab('call')
}

let deferredProfile: LiveContact | undefined
function contactUpdated(contact: LiveContact) {
  const previous = selectedContact.value
  if (!previous || previous.id !== contact.id) return
  live.contactMissing.value = false
  if (live.inCall.value) {
    deferredProfile = contact
    return
  }
  const before = profile(previous)
  const after = profile(contact)
  // 让档案变更跟随到下一通，同时保留用户在通话设置中单独修改的字段。
  for (const key of profileKeys) {
    if (live.form[key] === before[key]) live.form[key] = after[key]
  }
  linked.value = contact
}

async function updateProfile() {
  const contact = selectedContact.value
  const changes = profileChanges.value
  if (!contact || !changes || live.inCall.value || savingContact.value) return
  savingContact.value = true
  profileNotice.value = ''
  try {
    const updated = await liveApi.updateContact(contact.id, changes)
    if (selectedContact.value?.id === contact.id) {
      contactUpdated(updated)
      if (!profileChanges.value) profileNotice.value = '已更新联系人档案'
    }
    contactsVersion.value++
  } catch (error) {
    if (selectedContact.value?.id === contact.id) profileNotice.value = error instanceof Error ? error.message : '更新失败，请重试'
  } finally {
    savingContact.value = false
  }
}

function restoreProfile() {
  if (!selectedContact.value || live.inCall.value) return
  Object.assign(live.form, profile(selectedContact.value))
  profileNotice.value = ''
}

watch(() => live.form.contactId, id => {
  profileNotice.value = ''
  live.contactMissing.value = false
  if (!id) linked.value = undefined
  live.resetStatus()
})

function contactDeleted(id: string) {
  if (live.form.contactId === id) live.form.contactId = ''
  if (live.session.value?.contactId === id && !live.inCall.value) live.transcripts.value = []
  recovery.forget(id)
  conversation.value?.forget(id)
}

function showTranscript(session: LiveSession) {
  if (!session.contactId || !session.contactName) return
  conversation.value?.openChat({ id: session.contactId, name: session.contactName }, session.sessionId)
}

function clearLocalTranscript(id: string) {
  if (!live.inCall.value && live.session.value?.sessionId === id) live.transcripts.value = []
}

watch(live.inCall, async active => {
  if (!active && deferredProfile) {
    contactUpdated(deferredProfile)
    deferredProfile = undefined
  }
  await nextTick()
  if (active && main.value) main.value.scrollTop = 0
  if (!active && window.matchMedia('(max-width: 800px)').matches) {
    stage.value?.scrollIntoView()
  }
})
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
      <span class="status-pill" role="status" :data-active="live.inCall.value" :data-state="live.state.value">
        <span class="dot" />
        {{ stateText[live.state.value] }}
      </span>
    </header>

    <div v-if="loading" class="empty" role="status">正在读取服务配置…</div>
    <div v-else-if="startupError" class="gate">
      <div class="gate-card" role="alert">
        <p>{{ startupError }}</p>
        <button class="btn primary" @click="initialize">重新连接</button>
      </div>
    </div>
    <TokenGate v-else-if="gateVisible" @unlocked="handleUnlocked" />
    <template v-else-if="bootstrap">
      <div v-if="pendingCount || volatileCount" class="error-banner" role="alert">
        <template v-if="volatileCount">本机存储不可用，仍有 {{ volatileCount }} 条转写仅在内存中。请在关闭前重新保存。</template>
        <template v-else>已在本机暂存 {{ pendingCount }} 条转写，重新打开或联网后会自动补存到原联系人。</template>
        <button class="btn small" :disabled="retrying" @click="retryTranscripts">{{ retrying ? '正在保存…' : '重新保存' }}</button>
      </div>
      <main ref="main" class="app-main" :class="{ calling: live.inCall.value }">
        <aside class="side-panel">
          <nav class="tabs" aria-label="通话与管理">
            <button
              v-for="(label, key) in tabs" :key="key" class="tab"
              :class="{ active: tab === key }" :aria-current="tab === key ? 'page' : undefined"
              @click="switchTab(key)"
            >{{ label }}</button>
          </nav>
          <div ref="tabBody" class="tab-body">
            <ConfigPanel
              v-show="tab === 'call'" :live="live" :bootstrap="bootstrap"
              :contact-name="selectedContact?.name"
              :modified="!!profileChanges" :saving="savingContact" :profile-notice="profileNotice"
              @update-profile="updateProfile" @restore-profile="restoreProfile"
              @save-contact="saveAsContact"
              @go-voices="switchTab('voices')" @start="stage?.startCall()"
            />
            <VoiceManager
              v-show="tab === 'voices'" :active="tab === 'voices'" :live="live"
              :clone-enabled="bootstrap.cloneEnabled" :provider-configured="bootstrap.providerConfigured"
            />
            <ContactsPanel
              v-if="contactsOpened" v-show="tab === 'contacts'" ref="contactsPanel" :live="live"
              :version="contactsVersion" :chat-enabled="bootstrap.chatEnabled"
              @updated="contactUpdated" @contact-deleted="contactDeleted" @contact-missing="live.contactMissing.value = true"
              @open-chat="contact => conversation?.openChat(contact)"
              @use-for-call="useContactForCall"
            />
            <HistoryPanel v-if="tab === 'history'" :version="historyVersion" :local="local" :in-call="live.inCall.value"
              @transcript="showTranscript"
              @contact-synced="contactsVersion++"
              @local-transcript="(id, messages) => conversation?.openLocal(id, messages)"
              @cleared="clearLocalTranscript"
              @use-contact="(contact, mode) => useContactForCall(contact, false, mode)"
              :active-session-id="live.inCall.value ? live.session.value?.sessionId : undefined" />
          </div>
        </aside>
        <CallStage ref="stage" :live="live" :contact-name="selectedContact?.name" @configure="switchTab('call')" />
      </main>
      <ConversationDialog ref="conversation" :version="contactsVersion" :chat-enabled="bootstrap.chatEnabled"
        @sent="(id, reply) => contactsPanel?.showReply(id, reply)" />
    </template>
  </div>
</template>

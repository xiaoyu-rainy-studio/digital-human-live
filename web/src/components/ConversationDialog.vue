<script setup lang="ts">
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { liveApi } from '../api/live'
import type { LiveContact, LiveContactMessage } from '../types'
import TranscriptActions from './TranscriptActions.vue'

const props = defineProps<{ version: number; chatEnabled: boolean }>()
const emit = defineEmits<{ sent: [contactId: string, reply: LiveContactMessage] }>()
type Contact = Pick<LiveContact, 'id' | 'name'>
const transcriptId = ref<string>()
const localMessages = shallowRef<LiveContactMessage[]>()
const canChat = computed(() => props.chatEnabled && !transcriptId.value)
const messagePageSize = 50
const chatDialog = ref<HTMLDialogElement | null>(null)
const chatBox = ref<HTMLDivElement | null>(null)
const chatContact = ref<Contact | null>(null)
const chatMessages = ref<LiveContactMessage[]>([])
const chatLoading = ref(false)
const chatError = ref('')
const hasEarlier = ref(false)
const earlierLoading = ref(false)
const earlierError = ref('')
const latestPending = ref(false)
// 发送期间可以关闭弹窗。草稿和迟到的回复只属于原联系人。
const drafts = reactive<Record<string, { text: string; busy: boolean; error: string }>>({})
const draft = computed(() => chatContact.value && drafts[chatContact.value.id])
let messageRequest = 0
let earlierRequest = 0

watch(() => props.version, () => {
  if (chatContact.value && !localMessages.value) void loadMessages()
})

function forget(contactId: string) {
  delete drafts[contactId]
  if (chatContact.value?.id === contactId) closeChat()
}

defineExpose({ openChat, openLocal, forget })

function openLocal(sessionId: string, messages: LiveContactMessage[]) {
  openChat({ id: '', name: '本机' }, sessionId, messages)
}

function openChat(contact: Contact, sessionId?: string, local?: LiveContactMessage[]) {
  if (chatContact.value) closeChat()
  transcriptId.value = sessionId
  localMessages.value = local
  if (!sessionId) drafts[contact.id] ??= { text: '', busy: false, error: '' }
  chatContact.value = contact
  chatMessages.value = []
  void nextTick(() => chatDialog.value?.showModal())
  void loadMessages()
}

function closeChat() {
  messageRequest++
  earlierRequest++
  chatDialog.value?.close()
  chatContact.value = null
  transcriptId.value = undefined
  localMessages.value = undefined
  chatMessages.value = []
  hasEarlier.value = false
  earlierLoading.value = false
  earlierError.value = ''
  latestPending.value = false
}

function scrollToLatest() {
  const request = messageRequest
  void nextTick(() => {
    const box = chatBox.value
    if (box && request === messageRequest) box.scrollTop = box.scrollHeight
  })
}

function readingLatest() {
  const box = chatBox.value
  return !box || (!earlierLoading.value && box.scrollHeight - box.scrollTop - box.clientHeight < 24)
}

async function messagePage(contact: Contact, before?: string) {
  const local = localMessages.value
  if (!local) return liveApi.listMessages(contact.id, messagePageSize + 1, before, transcriptId.value)
  const end = before ? local.findIndex(item => item.id === before) : local.length
  return local.slice(Math.max(0, end - messagePageSize - 1), end)
}

async function loadMessages(jumpToLatest = false) {
  if (!chatContact.value) return
  const request = ++messageRequest
  chatLoading.value = true
  chatError.value = ''
  try {
    const messages = await messagePage(chatContact.value)
    if (request !== messageRequest) return
    const follow = jumpToLatest || readingLatest()
    // 补存可能在结束摘要之前插入记录，摘要自身的 ID 不变。用最新一页替换重叠区。
    const first = messages[0]?.id
    const overlap = chatMessages.value.findIndex(item => item.id === first)
    if (overlap >= 0) {
      const added = overlap + messages.length > chatMessages.value.length
      chatMessages.value.splice(overlap, chatMessages.value.length - overlap, ...messages)
      if (!follow && added) latestPending.value = true
    } else if (chatMessages.value.length && !follow) {
      // 新旧两页不相连时，先让用户读完当前记录。
      latestPending.value = true
      return
    } else {
      earlierRequest++
      earlierLoading.value = false
      earlierError.value = ''
      hasEarlier.value = messages.length > messagePageSize
      chatMessages.value = messages.slice(-messagePageSize)
    }
    if (follow) {
      latestPending.value = false
      scrollToLatest()
    }
  } catch (error: any) {
    if (request === messageRequest) chatError.value = error?.message || '对话记录加载失败'
  } finally {
    if (request === messageRequest) chatLoading.value = false
  }
}

async function loadEarlier(event: MouseEvent) {
  const before = chatMessages.value[0]?.id
  if (!chatContact.value || !before || !hasEarlier.value || earlierLoading.value || chatLoading.value) return
  const request = ++earlierRequest
  const button = event.currentTarget
  earlierLoading.value = true
  earlierError.value = ''
  try {
    const messages = await messagePage(chatContact.value, before)
    if (request !== earlierRequest || chatMessages.value[0]?.id !== before) return
    const box = chatBox.value
    const first = box?.querySelector<HTMLElement>('.chat-msg')
    const previousOffset = first?.offsetTop ?? 0
    hasEarlier.value = messages.length > messagePageSize
    const moveFocus = !hasEarlier.value && document.activeElement === button
    chatMessages.value.unshift(...messages.slice(-messagePageSize))
    await nextTick()
    if (request !== earlierRequest || !box || !first) return
    // 只补偿原首条消息的位移，避免把同时到达的新回复也算进去。
    box.scrollTop += first.offsetTop - previousOffset
    if (moveFocus) box.focus({ preventScroll: true })
  } catch (error: any) {
    if (request === earlierRequest) earlierError.value = error?.message || '更早记录加载失败'
  } finally {
    if (request === earlierRequest) earlierLoading.value = false
  }
}

async function sendChat(event?: KeyboardEvent) {
  if (event?.isComposing || event?.keyCode === 229) return
  const contact = chatContact.value
  const current = draft.value
  if (!canChat.value || !contact || !current || current.busy || !current.text.trim() || chatLoading.value || chatError.value) return
  const request = messageRequest
  const text = current.text
  current.busy = true
  current.error = ''
  try {
    const result = await liveApi.sendMessage(contact.id, text.trim())
    if (current.text === text) current.text = ''
    if (request === messageRequest && !latestPending.value) {
      const follow = readingLatest()
      chatMessages.value.push(result.userMessage, result.assistantMessage)
      if (follow) scrollToLatest()
      else latestPending.value = true
    } else if (chatContact.value?.id === contact.id) {
      void loadMessages(request === messageRequest)
    }
    emit('sent', contact.id, result.assistantMessage)
  } catch (error: any) {
    current.error = error?.message || '发送失败，请重试'
  } finally {
    current.busy = false
  }
}
</script>

<template>
  <dialog v-if="chatContact" ref="chatDialog" class="modal-mask" aria-labelledby="chat-title" @click.self="closeChat" @cancel.prevent="closeChat">
    <div class="modal">
      <div class="dialog-header">
        <h3 id="chat-title">{{ chatContact.name }} · {{ transcriptId ? '本次通话转写' : canChat ? '文字聊天' : '对话记录' }}</h3>
        <button class="btn small ghost" @click="closeChat">关闭</button>
      </div>
      <div v-if="chatMessages.length" class="field-label history-nav">
        <button v-if="hasEarlier" class="btn small" :aria-disabled="earlierLoading || chatLoading" aria-controls="chat-log" @click="loadEarlier">
          {{ earlierLoading ? '正在加载…' : earlierError ? '重试加载更早记录' : '加载更早记录' }}
        </button>
        <span v-else>已到最早记录</span>
        <button v-if="latestPending" class="btn small" :disabled="chatLoading" @click="loadMessages(true)">查看最新消息</button>
        <span v-else role="status">已加载 {{ chatMessages.length }} 条</span>
      </div>
      <div v-if="earlierError" class="field-error" role="alert">{{ earlierError }}</div>
      <div v-if="chatError" class="field-error" role="alert">
        {{ chatError }} <button class="btn small" @click="loadMessages(latestPending)">重新加载</button>
      </div>
      <div v-else-if="chatLoading" class="field-label" role="status">正在加载对话记录…</div>
      <div id="chat-log" ref="chatBox" class="chat-box" role="log" tabindex="0" aria-label="消息和通话转写" :aria-busy="chatLoading || earlierLoading">
        <div v-for="msg in chatMessages" :key="msg.id" class="chat-msg" :class="msg.role">
          {{ msg.content }}
        </div>
        <div v-if="!chatMessages.length && !chatLoading && !chatError" class="empty">还没有对话记录</div>
      </div>
      <TranscriptActions v-if="transcriptId && chatMessages.length" class="history-actions"
        :session-id="transcriptId" :items="localMessages" :contact-id="chatContact.id" :version="version" />
      <template v-if="canChat && draft">
        <div v-if="draft.error" class="field-error" role="alert">{{ draft.error }}</div>
        <div class="text-input" style="margin-top: 12px">
          <input v-model="draft.text" class="input" autofocus maxlength="8000" placeholder="输入消息…" aria-label="消息" @keydown.enter="sendChat" />
          <button class="btn primary" :disabled="draft.busy || chatLoading || !!chatError || !draft.text.trim()" @click="sendChat()">
            {{ draft.busy ? '发送中…' : '发送' }}
          </button>
        </div>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.history-nav { min-height: 30px; flex-wrap: wrap; gap: 6px; }
.history-nav [aria-disabled="true"] { opacity: 0.5; cursor: wait; }
.history-actions { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 8px; }
.chat-box { position: relative; overflow-anchor: none; }
.chat-box:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chat-msg { flex: none; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>

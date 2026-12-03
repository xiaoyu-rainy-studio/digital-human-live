<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { useLiveSession } from '../composables/useLiveSession'
import { api } from '../api/client'
import { compressAvatarImage } from '../utils/media'
import type { LiveContact, LiveContactMessage, LiveCreateContactInput } from '../types'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  contacts: LiveContact[]
  chatEnabled: boolean
}>()

const emit = defineEmits<{
  (e: 'contacts-changed', list: LiveContact[]): void
  (e: 'use-for-call', contact: LiveContact): void
}>()

const live = computed(() => props.live)
const list = ref<LiveContact[]>([])
const loading = ref(false)
const editorVisible = ref(false)
const editingId = ref<string | null>(null)
const editorForm = ref<LiveCreateContactInput>(emptyForm())
const chatContact = ref<LiveContact | null>(null)
const chatMessages = ref<LiveContactMessage[]>([])
const chatDraft = ref('')
const chatBusy = ref(false)
const avatarInput = ref<HTMLInputElement | null>(null)

function emptyForm(): LiveCreateContactInput {
  return {
    name: '',
    relation: '',
    userNickname: '',
    persona: '',
    memory: '',
    speechStyle: '',
    voice: 'Tina',
    avatarUri: '',
    knowledgeTitle: '',
    knowledgeUri: '',
    knowledgeText: '',
  }
}

onMounted(() => void refresh())

async function refresh() {
  loading.value = true
  try {
    list.value = await api<LiveContact[]>('/api/live/contacts')
    emit('contacts-changed', list.value)
  } catch {
    // 列表失败静默，面板内提示空态
  } finally {
    loading.value = false
  }
}

function openCreate() {
  editingId.value = null
  editorForm.value = emptyForm()
  editorVisible.value = true
}

function openEdit(contact: LiveContact) {
  editingId.value = contact.id
  editorForm.value = {
    name: contact.name,
    relation: contact.relation,
    userNickname: contact.userNickname,
    persona: contact.persona,
    memory: contact.memory,
    speechStyle: contact.speechStyle,
    voice: contact.voice || 'Tina',
    avatarUri: contact.avatarUri,
    knowledgeTitle: contact.knowledgeTitle,
    knowledgeUri: contact.knowledgeUri,
    knowledgeText: contact.knowledgeText || '',
  }
  editorVisible.value = true
}

async function saveEditor() {
  if (!editorForm.value.name.trim()) return
  const body = { ...editorForm.value }
  try {
    if (editingId.value) {
      await api(`/api/live/contacts/${encodeURIComponent(editingId.value)}`, { method: 'PUT', body })
    } else {
      await api('/api/live/contacts', { method: 'POST', body })
    }
    editorVisible.value = false
    await refresh()
  } catch (error: any) {
    alert(error?.message || '保存失败')
  }
}

async function removeContact(contact: LiveContact) {
  if (!window.confirm(`确定删除联系人「${contact.name}」？聊天记录将一并删除。`)) return
  try {
    await api(`/api/live/contacts/${encodeURIComponent(contact.id)}`, { method: 'DELETE' })
    if (chatContact.value?.id === contact.id) chatContact.value = null
    await refresh()
  } catch (error: any) {
    alert(error?.message || '删除失败')
  }
}

async function onAvatarFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    editorForm.value.avatarUri = await compressAvatarImage(file, 512)
  } catch (error: any) {
    alert(error?.message || '图片处理失败')
  }
}

async function openChat(contact: LiveContact) {
  chatContact.value = contact
  chatDraft.value = ''
  try {
    chatMessages.value = await api<LiveContactMessage[]>(`/api/live/contacts/${encodeURIComponent(contact.id)}/messages?limit=60`)
  } catch (error: any) {
    chatMessages.value = []
    alert(error?.message || '聊天记录加载失败')
  }
}

async function sendChat() {
  const contact = chatContact.value
  const content = chatDraft.value.trim()
  if (!contact || !content || chatBusy.value) return
  chatBusy.value = true
  try {
    const result = await api<{ userMessage: LiveContactMessage; assistantMessage: LiveContactMessage }>(
      `/api/live/contacts/${encodeURIComponent(contact.id)}/messages`,
      { method: 'POST', body: { content } },
    )
    chatMessages.value.push(result.userMessage, result.assistantMessage)
    chatDraft.value = ''
    await refresh()
  } catch (error: any) {
    alert(error?.message || '发送失败')
  } finally {
    chatBusy.value = false
  }
}

function initial(contact: LiveContact) {
  return contact.name?.trim()?.slice(0, 1) || '人'
}
</script>

<template>
  <div>
    <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px">
      <div class="field-label" style="margin: 0">数字人联系人（{{ list.length }}）</div>
      <button class="btn small primary" @click="openCreate">＋ 新建</button>
    </div>
    <p style="color: var(--text-faint); font-size: 12px; line-height: 1.6; margin: 0 0 12px">
      联系人 = 可复用的数字人档案（人设/形象/音色/知识库）。点「通话」一键带入配置，也可用文字与 TA 聊天。
    </p>

    <div class="list">
      <div v-for="contact in list" :key="contact.id" class="card">
        <div class="card-row">
          <div class="contact-avatar">
            <img v-if="contact.avatarUri" :src="contact.avatarUri" alt="" />
            <span v-else>{{ initial(contact) }}</span>
          </div>
          <div class="card-main">
            <div class="card-title">
              {{ contact.name }}
              <span v-if="contact.relation" class="badge">{{ contact.relation }}</span>
            </div>
            <div class="card-sub">{{ contact.lastMessage || '还没有对话' }}</div>
          </div>
          <div class="card-actions">
            <button class="btn small primary" @click="emit('use-for-call', contact)">通话</button>
            <button v-if="chatEnabled" class="btn small" @click="openChat(contact)">聊天</button>
            <button class="btn small ghost" @click="openEdit(contact)">编辑</button>
            <button class="btn small ghost" style="color: var(--danger)" @click="removeContact(contact)">删</button>
          </div>
        </div>
      </div>
      <div v-if="!list.length && !loading" class="empty">
        还没有联系人<br />点右上角「＋ 新建」创建第一个数字人档案
      </div>
    </div>

    <!-- 编辑弹窗 -->
    <div v-if="editorVisible" class="modal-mask" @click.self="editorVisible = false">
      <div class="modal">
        <h3>{{ editingId ? '编辑联系人' : '新建联系人' }}</h3>
        <div class="field">
          <div class="field-label">姓名 *</div>
          <input v-model="editorForm.name" class="input" placeholder="例：小雅" />
        </div>
        <div style="display: flex; gap: 10px">
          <div class="field" style="flex: 1">
            <div class="field-label">关系</div>
            <input v-model="editorForm.relation" class="input" placeholder="例：课程助教" />
          </div>
          <div class="field" style="flex: 1">
            <div class="field-label">TA 如何称呼你</div>
            <input v-model="editorForm.userNickname" class="input" placeholder="例：老板" />
          </div>
        </div>
        <div class="field">
          <div class="field-label">形象图</div>
          <div class="avatar-picker">
            <label class="avatar-preview">
              <img v-if="editorForm.avatarUri" :src="editorForm.avatarUri" alt="" />
              <span v-else>上传</span>
              <input type="file" accept="image/*" style="display: none" @change="onAvatarFile" />
            </label>
            <textarea v-model="editorForm.avatarUri" class="textarea" style="flex: 1; min-height: 84px; font-size: 12px" placeholder="或粘贴图片地址" />
          </div>
        </div>
        <div class="field">
          <div class="field-label">人设（留空则按下方记忆/语气自动生成）</div>
          <textarea v-model="editorForm.persona" class="textarea" rows="3" />
        </div>
        <div class="field">
          <div class="field-label">记忆与背景</div>
          <textarea v-model="editorForm.memory" class="textarea" rows="2" />
        </div>
        <div class="field">
          <div class="field-label">说话风格</div>
          <input v-model="editorForm.speechStyle" class="input" />
        </div>
        <div class="field">
          <div class="field-label">音色</div>
          <select v-model="editorForm.voice" class="select">
            <option v-for="voice in live.voiceOptions.value" :key="voice.id" :value="voice.id">
              {{ voice.name }}（{{ voice.id }}）
            </option>
          </select>
        </div>
        <div class="field">
          <div class="field-label">知识库文本</div>
          <input v-model="editorForm.knowledgeTitle" class="input" style="margin-bottom: 8px" placeholder="资料标题" />
          <textarea v-model="editorForm.knowledgeText" class="textarea" rows="3" />
        </div>
        <div class="modal-actions">
          <button class="btn ghost" @click="editorVisible = false">取消</button>
          <button class="btn primary" @click="saveEditor">保存</button>
        </div>
      </div>
    </div>

    <!-- 聊天弹窗 -->
    <div v-if="chatContact" class="modal-mask" @click.self="chatContact = null">
      <div class="modal">
        <h3>与 {{ chatContact.name }} 文字聊天</h3>
        <div class="chat-box">
          <div v-for="msg in chatMessages" :key="msg.id" class="chat-msg" :class="msg.role">
            {{ msg.content }}
          </div>
          <div v-if="!chatMessages.length" class="empty">还没有聊天记录，发第一条消息吧</div>
        </div>
        <div class="text-input" style="margin-top: 12px">
          <input v-model="chatDraft" class="input" placeholder="输入消息…" @keydown.enter="sendChat" />
          <button class="btn primary" :disabled="chatBusy || !chatDraft.trim()" @click="sendChat">
            {{ chatBusy ? '…' : '发送' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

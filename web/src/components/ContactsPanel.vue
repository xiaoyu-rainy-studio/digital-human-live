<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { imageIssue } from '../../../shared/call-input'
import type { useLiveSession } from '../composables/useLiveSession'
import { liveApi } from '../api/live'
import { isVoiceUnavailable } from '../utils/voice'
import AvatarPicker from './AvatarPicker.vue'
import type { LiveContact, LiveContactMessage, LiveCreateContactInput } from '../types'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  version: number
  chatEnabled: boolean
}>()

const emit = defineEmits<{
  (e: 'updated', contact: LiveContact): void
  (e: 'contact-missing'): void
  (e: 'open-chat', contact: LiveContact): void
  (e: 'contact-deleted', id: string): void
  (e: 'use-for-call', contact: LiveContact, keepGreeting?: boolean): void
}>()

const live = computed(() => props.live)
const list = ref<LiveContact[]>([])
const previewable = computed(() => new Set(list.value
  .filter(item => item.avatarUri && !imageIssue(item.avatarUri))
  .map(item => item.id)))
const search = ref('')
const filtered = computed(() => {
  const term = search.value.trim().toLowerCase()
  if (!term || list.value.length < 2) return list.value
  return list.value.filter(contact => contact.name.toLowerCase().includes(term) || contact.relation.toLowerCase().includes(term))
})
const loading = ref(false)
const listError = ref('')
const deletingId = ref('')
const activeContactId = computed(() => live.value.inCall.value
  ? live.value.session.value?.contactId || live.value.form.contactId
  : null)
const editorDialog = ref<HTMLDialogElement | null>(null)
const editorVisible = ref(false)
const fromCall = ref(false)
const editingId = ref<string | null>(null)
const editorForm = ref<LiveCreateContactInput>({ name: '' })
const editorError = ref('')
const saving = ref(false)
const avatarBusy = ref(false)
const avatarInvalid = ref(false)
const selectedVoice = computed(() => live.value.voiceOptions.value.find(v => v.id === editorForm.value.voice))
const invalidVoice = computed(() => isVoiceUnavailable(selectedVoice.value))
const knowledgeTooLong = computed(() => (editorForm.value.knowledgeText?.length ?? 0) > 30_000)
const canSave = computed(() => !!editorForm.value.name.trim() && !knowledgeTooLong.value && !invalidVoice.value
  && !avatarBusy.value && !avatarInvalid.value && !saving.value)

let listRequest = 0
onBeforeUnmount(() => { listRequest++ })

watch(() => props.version, refresh, { immediate: true })

async function refresh() {
  const request = ++listRequest
  const linkedId = props.live.form.contactId
  loading.value = true
  listError.value = ''
  try {
    const contacts = await liveApi.listContacts()
    if (request !== listRequest) return
    list.value = contacts
    if (contacts.length < 2) search.value = ''
    // 列表返回前可能已从历史带入另一个联系人，旧列表不能更新新档案或判定其丢失。
    if (!linkedId || linkedId !== props.live.form.contactId) return
    const linked = contacts.find(contact => contact.id === linkedId)
    if (linked) emit('updated', linked)
    else if (!props.live.inCall.value) emit('contact-missing')
  } catch (error: any) {
    if (request === listRequest) listError.value = error?.message || '联系人加载失败'
  } finally {
    if (request === listRequest) loading.value = false
  }
}

function openFromCall() {
  const { form, inCall, imageBusy, imageInvalid } = props.live
  if (inCall.value || imageBusy.value || imageInvalid.value || form.contactId || editorVisible.value) return
  openEditor()
  fromCall.value = true
  Object.assign(editorForm.value, {
    avatarUri: form.imageUri, persona: form.persona, voice: form.voice,
    knowledgeTitle: form.knowledgeTitle, knowledgeUri: form.knowledgeUri, knowledgeText: form.knowledgeText,
  })
  initialForm = { ...editorForm.value }
}

function showFirst(contact: LiveContact) {
  list.value = [contact, ...list.value.filter(item => item.id !== contact.id)]
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
}

function showReply(id: string, reply: LiveContactMessage) {
  // 普通回复只更新一条预览，避免每条消息都重新下载全部头像和知识库。
  if (loading.value) return void refresh()
  const contact = list.value.find(item => item.id === id)
  if (!contact) return
  if (contact.updatedAt && reply.createdAt && contact.updatedAt > reply.createdAt) return
  showFirst({ ...contact, lastMessage: reply.content, updatedAt: reply.createdAt })
}

defineExpose({ openFromCall, showReply })

let initialForm: LiveCreateContactInput
function openEditor(contact?: LiveContact) {
  fromCall.value = false
  editingId.value = contact?.id ?? null
  editorForm.value = {
    name: contact?.name || '',
    relation: contact?.relation || '',
    userNickname: contact?.userNickname || '',
    persona: contact?.autoPersona ? '' : contact?.persona || '',
    memory: contact?.memory || '',
    speechStyle: contact?.speechStyle || '',
    voice: contact?.voice || 'Tina',
    avatarUri: contact?.avatarUri || '',
    knowledgeTitle: contact?.knowledgeTitle || '',
    knowledgeUri: contact?.knowledgeUri || '',
    knowledgeText: contact?.knowledgeText || '',
    pinned: contact?.pinned ?? false,
  }
  initialForm = { ...editorForm.value }
  editorError.value = ''
  avatarBusy.value = false
  avatarInvalid.value = false
  editorVisible.value = true
  void nextTick(() => editorDialog.value?.showModal())
}

function cancelEditor() {
  if (saving.value) return
  const keys = Object.keys(editorForm.value) as (keyof LiveCreateContactInput)[]
  if (keys.some(key => editorForm.value[key] !== initialForm[key]) && !window.confirm('联系人还有未保存的修改，确定放弃吗？')) return
  closeEditor()
}

function closeEditor() {
  editorDialog.value?.close()
  editorVisible.value = false
}

async function saveEditor() {
  if (!canSave.value) return
  saving.value = true
  editorError.value = ''
  const body = { ...editorForm.value }
  try {
    const contact = editingId.value
      ? await liveApi.updateContact(editingId.value, body)
      : await liveApi.createContact(body)
    if (editingId.value) emit('updated', contact)
    showFirst(contact)
    if (!filtered.value.some(item => item.id === contact.id)) search.value = ''
    if (fromCall.value) emit('use-for-call', contact, true)
    closeEditor()
    void refresh()
  } catch (error: any) {
    editorError.value = error?.message || '保存失败'
  } finally {
    saving.value = false
  }
}

async function removeContact(contact: LiveContact) {
  if (deletingId.value || activeContactId.value === contact.id) return
  if (!window.confirm(`确定删除联系人「${contact.name}」？文字消息和通话转写将一并删除。`)) return
  deletingId.value = contact.id
  try {
    await liveApi.deleteContact(contact.id)
    list.value = list.value.filter(item => item.id !== contact.id)
    if (list.value.length < 2) search.value = ''
    emit('contact-deleted', contact.id)
    void refresh()
  } catch (error: any) {
    listError.value = error?.message || '删除失败'
  } finally {
    deletingId.value = ''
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
      <div class="card-actions">
        <button class="btn small" :disabled="loading" @click="refresh">{{ loading ? '刷新中…' : '刷新' }}</button>
        <button class="btn small primary" @click="openEditor()">＋ 新建</button>
      </div>
    </div>
    <p style="color: var(--text-faint); font-size: 12px; line-height: 1.6; margin: 0 0 12px">
      {{ live.inCall.value ? '通话结束后可以切换联系人。' : '点「通话」将联系人的形象、人设、音色和知识库带入通话设置。' }}
    </p>

    <input v-if="list.length > 1" v-model="search" type="search" class="input contact-search"
      aria-label="搜索联系人姓名或关系" placeholder="搜索姓名或关系" />
    <div v-if="listError" class="field-error" role="alert">
      {{ listError }} <button class="btn small" @click="refresh">重新加载</button>
    </div>
    <div class="list">
      <div v-for="contact in filtered" :key="contact.id" class="card contact-card">
        <div class="card-row">
          <div class="contact-avatar">
            <img v-if="previewable.has(contact.id)" :key="contact.avatarUri" :src="contact.avatarUri" alt=""
              loading="lazy" referrerpolicy="no-referrer" @error="($event.currentTarget as HTMLImageElement).hidden = true" />
            <span>{{ initial(contact) }}</span>
          </div>
          <div class="card-main">
            <div class="card-title">
              {{ contact.name }}
              <span v-if="contact.pinned" class="badge accent">置顶</span>
              <span v-if="contact.relation" class="badge">{{ contact.relation }}</span>
            </div>
            <div class="card-sub">{{ contact.lastMessage || '还没有对话' }}</div>
          </div>
          <div class="card-actions">
            <button class="btn small primary" :disabled="live.inCall.value || deletingId === contact.id" @click="emit('use-for-call', contact)">
              {{ activeContactId === contact.id ? '通话中' : '通话' }}
            </button>
            <button class="btn small" :disabled="deletingId === contact.id" @click="emit('open-chat', contact)">
              {{ chatEnabled ? '聊天' : '记录' }}
            </button>
            <button class="btn small ghost" :disabled="deletingId === contact.id" @click="openEditor(contact)">编辑</button>
            <button class="btn small ghost" style="color: var(--danger)" :disabled="!!deletingId || activeContactId === contact.id" @click="removeContact(contact)">
              {{ deletingId === contact.id ? '删除中…' : '删除' }}
            </button>
          </div>
        </div>
      </div>
      <div v-if="!list.length && loading" class="empty" role="status">正在加载联系人…</div>
      <div v-else-if="!list.length && !listError" class="empty">
        还没有联系人<br />点右上角「＋ 新建」创建第一个数字人档案
      </div>
      <div v-else-if="list.length && !filtered.length" class="empty" role="status">
        没有匹配的联系人 <button class="link-btn" @click="search = ''">清空搜索</button>
      </div>
    </div>

    <!-- 通话页也能打开同一个编辑器，不受联系人标签页显隐影响。 -->
    <Teleport to="body">
      <dialog v-if="editorVisible" ref="editorDialog" class="modal-mask" aria-labelledby="editor-title" @cancel.prevent="cancelEditor">
        <fieldset class="modal" :disabled="saving">
          <div class="dialog-header">
            <h3 id="editor-title">{{ fromCall ? '保存为联系人' : editingId ? '编辑联系人' : '新建联系人' }}</h3>
            <button class="btn small ghost" @click="cancelEditor">关闭</button>
          </div>
          <div v-if="fromCall" class="notice">已填入当前形象、人设、音色和知识库。保存后，接下来的通话转写会关联到这个联系人。</div>
          <div class="field">
            <div class="field-label">
              <label for="contact-name">姓名 *</label>
              <label class="switch"><input v-model="editorForm.pinned" type="checkbox" />置顶联系人</label>
            </div>
            <input id="contact-name" v-model="editorForm.name" class="input" maxlength="80" autofocus required placeholder="例：小雅" />
          </div>
          <div style="display: flex; gap: 10px">
            <div class="field" style="flex: 1">
              <label class="field-label" for="contact-relation">关系</label>
              <input id="contact-relation" v-model="editorForm.relation" class="input" placeholder="例：课程助教" />
            </div>
            <div class="field" style="flex: 1">
              <label class="field-label" for="contact-nickname">TA 如何称呼你</label>
              <input id="contact-nickname" v-model="editorForm.userNickname" class="input" placeholder="例：老板" />
            </div>
          </div>
          <div class="field">
            <div class="field-label">形象图</div>
            <AvatarPicker v-model="editorForm.avatarUri" :max-size="512" @busy="avatarBusy = $event" @invalid="avatarInvalid = $event" />
          </div>
          <div class="field">
            <label class="field-label" for="contact-persona">人设 <span class="hint">留空自动生成</span></label>
            <textarea id="contact-persona" v-model="editorForm.persona" class="textarea" rows="3" maxlength="50000"
              placeholder="留空时，人设会随姓名、关系、称呼、记忆和说话风格一起更新。" />
          </div>
          <div class="field">
            <label class="field-label" for="contact-memory">记忆与背景</label>
            <textarea id="contact-memory" v-model="editorForm.memory" class="textarea" rows="2" maxlength="20000" />
          </div>
          <div class="field">
            <label class="field-label" for="contact-style">说话风格</label>
            <input id="contact-style" v-model="editorForm.speechStyle" class="input" maxlength="4000" />
          </div>
          <div class="field">
            <label class="field-label" for="contact-voice">音色</label>
            <select id="contact-voice" v-model="editorForm.voice" class="select">
              <option v-if="editorForm.voice && !selectedVoice" :value="editorForm.voice">{{ editorForm.voice }}（未在目录中）</option>
              <option v-for="voice in live.voiceOptions.value" :key="voice.id" :value="voice.id" :disabled="isVoiceUnavailable(voice)">
                {{ voice.name }}{{ voice.name === voice.id ? '' : '（' + voice.id + '）' }}
                {{ voice.state === 'failed' ? '· 克隆失败' : voice.state === 'processing' ? '· 处理中' : voice.state === 'unknown' ? '· 待确认' : '' }}
              </option>
            </select>
            <div v-if="invalidVoice" class="field-error">当前音色暂不可用，请选择其他音色。</div>
          </div>
          <div class="field">
            <label class="field-label" for="contact-knowledge">知识库文本</label>
            <div v-if="editorForm.knowledgeUri" class="card-row knowledge-source">
              <input class="input" aria-label="知识库来源地址" :value="editorForm.knowledgeUri" readonly />
              <button class="btn small" @click="editorForm.knowledgeUri = ''">移除来源</button>
            </div>
            <input v-model="editorForm.knowledgeTitle" class="input" style="margin-bottom: 8px" aria-label="资料标题" placeholder="资料标题" />
            <textarea id="contact-knowledge" v-model="editorForm.knowledgeText" class="textarea" rows="3" maxlength="30000" />
            <div v-if="knowledgeTooLong" class="field-error">联系人最多保存 30000 字知识库，请精简后保存。</div>
          </div>
          <div v-if="editorError" class="field-error" role="alert">{{ editorError }}</div>
          <div class="modal-actions">
            <button class="btn ghost" @click="cancelEditor">取消</button>
            <button class="btn primary" :disabled="!canSave" @click="saveEditor">{{ saving ? '保存中…' : fromCall ? '保存并关联' : '保存' }}</button>
          </div>
        </fieldset>
      </dialog>
    </Teleport>
  </div>
</template>

<style scoped>
fieldset.modal { margin: 0; min-width: 0; }
.contact-search { margin-bottom: 12px; }
.contact-avatar img:not([hidden]) + span { display: none; }
.knowledge-source { margin-bottom: 8px; }
.knowledge-source .input { min-width: 0; }
.knowledge-source .btn { flex: none; }
</style>
